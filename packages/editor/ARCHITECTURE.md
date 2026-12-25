# Editor service architecture

How the editor service in `packages/editor/` works: the protocol and what each request answers, the runs and failures,
run control, coverage, the recorder, the build, and the reads and the connection behind the rules. The rules are in
[`AGENTS.md`](AGENTS.md). This file is reference material: open the section for the area you change.

## Contents

- [Overview](#overview)
  - [Terms](#terms)
  - [Source files](#source-files)
- [Protocol](#protocol)
  - [Clients and versions](#clients-and-versions)
  - [Requests and notifications](#requests-and-notifications)
  - [What the clients render](#what-the-clients-render)
  - [The failures answer](#the-failures-answer)
  - [Instance status](#instance-status)
- [Runs and failures](#runs-and-failures)
  - [Latest run and baseline](#latest-run-and-baseline)
  - [Failure diagnostics and runs laid over](#failure-diagnostics-and-runs-laid-over)
  - [Failures that follow the edits](#failures-that-follow-the-edits)
  - [File summary and the test at a position](#file-summary-and-the-test-at-a-position)
  - [Test items](#test-items)
  - [Test runs](#test-runs)
  - [Failure lines and Flake Lab lines](#failure-lines-and-flake-lab-lines)
  - [Run streams and polling](#run-streams-and-polling)
  - [Runs in progress and the run verdict](#runs-in-progress-and-the-run-verdict)
  - [CI runs of the branch](#ci-runs-of-the-branch)
  - [Watching a CI lane](#watching-a-ci-lane)
  - [The editor's own run](#the-editors-own-run)
- [Breakpoints and picked locators](#breakpoints-and-picked-locators)
  - [Breakpoints](#breakpoints)
  - [Picked locators](#picked-locators)
- [Run control](#run-control)
  - [Run sessions](#run-sessions)
  - [Controls, breakpoints and the paused page](#controls-breakpoints-and-the-paused-page)
  - [Stops no pause bar shows](#stops-no-pause-bar-shows)
  - [The hub](#the-hub)
  - [The Runs window's page](#the-runs-windows-page)
  - [The live view](#the-live-view)
  - [Share live](#share-live)
  - [Code from a stop](#code-from-a-stop)
  - [A run that debugs a failure](#a-run-that-debugs-a-failure)
  - [Agents](#agents)
  - [Another host](#another-host)
  - [The discovery file](#the-discovery-file)
- [Coverage](#coverage)
  - [Coverage marks](#coverage-marks)
  - [Uncovered changes](#uncovered-changes)
- [Analysis and completion](#analysis-and-completion)
  - [Diagnostics and quick fixes](#diagnostics-and-quick-fixes)
  - [Completion](#completion)
- [Contexts and the instance client](#contexts-and-the-instance-client)
  - [Contexts](#contexts)
  - [Instance client and proxy](#instance-client-and-proxy)
- [Desktop jobs](#desktop-jobs)
- [Recorder](#recorder)
  - [Project options, Node and the launcher](#project-options-node-and-the-launcher)
  - [Recording updates](#recording-updates)
  - [Page candidates and placement](#page-candidates-and-placement)
  - [Imports](#imports)
  - [Recording from a paused test](#recording-from-a-paused-test)
- [Build output](#build-output)
- [Commands](#commands)
  - [How a command is built](#how-a-command-is-built)
  - [Run variables](#run-variables)
  - [Environments](#environments)
  - [The folder a command runs in](#the-folder-a-command-runs-in)
- [Reads and caching](#reads-and-caching)
  - [Background reads](#background-reads)
  - [Evidence files](#evidence-files)
  - [Pushed changes](#pushed-changes)
  - [Response cache](#response-cache)
  - [Failures placed by one context](#failures-placed-by-one-context)
  - [Refresh order](#refresh-order)
- [Connection](#connection)
  - [Connection order and watching `HEAD`](#connection-order-and-watching-head)
  - [API key and MCP server](#api-key-and-mcp-server)
- [Tests](#tests)

## Overview

The editor service is one language server. `npm run editor:build` bundles it into `dist/piwi-language-server.cjs`, and
every editor client ships that bundle and starts it over stdio: the VS Code extension and the JetBrains plugin. All
editor logic lives here, so the clients stay thin and both editors give the same answers.

The service speaks the Language Server Protocol (LSP) for diagnostics, quick fixes, hover and completion. It adds its
own requests and notifications (`piwi/…`) for what each editor draws natively.

### Terms

- **Instance**: a Piwi server the service reads, either a team's shared one or the one the desktop app runs on this
  machine.
- **Context**: one Playwright config of the workspace (`PiwiContext` in `src/context.ts`), named by its folder (`root`).
  Each context has its own connection, project, branch and cached indexes. Several configs of one repository may read
  one project.
- **Indexes**: what the instance computed for the project. The locator index says which locators the tests call, where,
  and on which pages; the code index says which source files the tests reach; the catalog lists the project's test
  cases. Beside them come lists: flaky tests, Flake Lab, quarantine, selections, timeout opportunities, the function
  catalog and the vocabulary (tags and features).
- **Baseline**: the complete run the workspace is compared with (`run` in `piwi/failures`). The client chooses how it
  is found; the default choice, the **ladder**, takes the latest complete run of the checked-out branch, else of the
  default branch, else of any branch. The `baseline` field of the answers holds the choice and a label of what it found.
- **Runs laid over** the baseline (overlays): the runs of its branch that finished after it, whole or partial.
- **Latest run**: what the service reads for a context: the baseline, the runs laid over it, and the failures as they
  stand after them (`PiwiContext.failures`, read by `refreshRun`).
- **Live run**: a run in progress that a context follows (`live` in `piwi/runStatus`).
- **The editor's own run**: a run started by a command the service built, recognized by the ref that command carries.
- **Run channel**: the record channel's socket as a test run names it (`PIWI_RUN_CHANNEL`). Each worker of the run
  keeps a connection to it.
- **Run session**: a run the service built, as its workers tell it over the run channel, by the ref of its command.
- **Stop**: a worker stopped before a call (at a breakpoint, after Step or Pause, at a line it was run to, at
  `page.pause()`), named by the time it stopped (`RunStop.since`).
- **Pause bar**: Piwi's bar in the page of a stopped test. A headed run shows it, a headless run does not
  (`RunStop.bar`).
- **Hub**: the WebSocket through which Piwi Picker follows and steers the runs the service built.
- **Agent**: a coding agent of this machine (Claude Code, Copilot, Cursor) that follows and steers the same runs
  through the service's MCP server ([Agents](#agents)).
- **Code from a stop**: the code an action at a stop writes above the stopped line (Assert, Assert a region, Mock a
  request), which the client writes.
- **Push**: a notification the service sends unasked, carrying a whole answer: `piwi/failuresChanged` carries what
  `piwi/failures` answers.

### Source files

- `src/main.ts`: the bundle's entry point; it serves over stdio, or over the transport the client names (`--stdio`,
  `--node-ipc`, `--socket=<port>`), and writes the discovery file once the service listens and removes it as it stops.
- `src/server.ts`: the language server: the LSP features, the custom requests, the timers and the pushes.
- `src/protocol.ts`: the custom requests, the notifications and their types; both clients mirror it.
- `src/context.ts`: one Playwright config of the workspace (`PiwiContext`): its connection, project, branch and cached
  indexes.
- `src/workspace.ts`: the configs the workspace holds and the git reads (`committedTextAt`, `mergeBase`, `headFiles`).
- `src/actions.ts`: the editors' action catalog: each action's VS Code command id, JetBrains action ids and title,
  which `tests/actions.test.ts` holds both manifests to.
- `src/settings.ts`, `src/settings.json`: the editors' settings registry: each option's VS Code key and JetBrains
  field, its group and order, its scope (a team's or a person's), type, default and choice labels, the editor's own
  word where the two differ; VS Code's manifest and the JetBrains settings page are held to it.
- `src/onboarding.ts`, `src/onboarding.json`: the onboarding script, the first steps with Piwi written once: each
  step's title, its text in each editor's words, its button as an action of the catalog and the docs screenshot it
  shows; VS Code's walkthrough plays it and the JetBrains plugin's `OnboardingSteps` restates it, held to the file by
  `tests/onboarding.test.ts`, `apps/vscode/tests/walkthrough.test.ts` and `GlueTest`.
- `src/words.ts`, `src/words.json`: the words both clients write themselves (a stop's controls and code actions with
  their short labels, a recording's states and controls, a worker's and a CI lane's name, the choices of Hold failures),
  `{name}` for a value the client fills in; VS Code reads them, and the JetBrains plugin's `EditorWords.WORDS` restates
  them, held to the file by `GlueTest`.
- `src/analysis.ts`: the pure half: locators per line, stability findings, failure placement, breakpoints, completion.
- `src/commands.ts`: every command line a client runs.
- `src/failure-tree.ts`: the failures tree both clients draw (`failuresAnswer`).
- `src/test-listing.ts`: the listing, the tests Playwright lists for each config (`TestListings`); `src/test-tree.ts`:
  the test tree both clients draw (`configTree`).
- `src/coverage.ts`: coverage marks and uncovered changes.
- `src/piwi-client.ts`, `src/http.ts`: the requests to an instance, the shared response cache and the proxy.
- `src/run-stream.ts`, `src/run-watch.ts`: the instance's event streams, the poll, runs in progress and run verdicts.
- `src/ci-sessions.ts`: the CI runs of the branch while they run, as read-only sessions (`piwi/ciSessionChanged`).
- `src/ci-watch.ts`: the client's watch of a CI run's lane through the instance (`piwi/ciWatch`, `piwi/ciFrame`).
- `src/desktop-jobs.ts`: the jobs passed to the desktop app.
- `src/run-sessions.ts`: the run sessions, and the controls the client and the hub send their workers.
- `src/running-lines.ts`: the running line of each lane, from the watched lane's call log and the workers' positions.
- `src/own-run-tests.ts`: the tests of the runs the service follows, as their test lines show them.
- `src/run-hub.ts`: the hub's WebSocket, for Piwi Picker.
- `src/hub-windows.ts`, `src/runs-window-http.ts`: the Runs windows a hub streams to (the desktop shell's, the
  editor's), and the editor's hub serving the Runs window's page with their routes.
- `src/trace-viewer.ts`: **Open the trace so far**: the checks a trace file a worker names passes, and Playwright's trace
  viewer started on it from the project's own Playwright.
- `src/stop-actions.ts`, `src/stop-code.ts`, `src/run-lines.ts`: the code from a stop, rendered, and placed where the
  stopped statement stands now.
- `src/discovery.ts`: the discovery file, `~/.piwi/editors/<pid>.json`, written and read.
- `src/debug-run.ts`: a run that debugs a failure (**Debug in my editor**): its test, its one-shot stop and the
  suggested locator outlined there.
- `src/agent-server.ts`, `src/run-agent.ts`: the MCP server for the agents of this machine, and its tools.
- `src/mcp-protocol.ts`: MCP's JSON-RPC pieces and each request's era (legacy or `2026-07-28`), shared with the
  instance's MCP server.
- `src/run-host.ts`: the run control another host builds on, the desktop app's server.
- `src/shell-runs.ts`, `src/shell-run-events.ts`: the hub of the runs a desktop shell starts, built on it, which the
  desktop app's server and Piwi Runner's host run, and what its window reads and sends.
- `src/shell-runs-routes.ts`, `src/shell-runs-http.ts`: that hub's routes, framework-neutral, and on a bare
  `node:http` host.
- `src/shell-runs-socket.ts`: a window's stream of that hub on a WebSocket the host accepts, and its upgrade check.
- `src/run-target.ts`, `src/run-target-view.ts`: a run target of one team instance (**Run on my machine**) as a host
  serves it, the desktop app's server on its `/api/desktop/run-target` routes, and what its window shows.
- `src/run-target-routes.ts`, `src/run-target-http.ts`: those routes, framework-neutral, and on a bare `node:http` host.
- `src/run-target-session.ts`, `src/run-target-stream.ts`, `src/desktop-page.ts`: the window's session bootstrap, the
  window's and the shell's event streams, and the dashboard page the window shows. Also served by that host.
- `src/host-guard.ts`: who may call a host of the shell's routes (the access token, a browser's request), and the proof
  of the token it answers the shell's health challenge with, over the request shape every host builds.
- `src/recorder/`: recording from the editor: the project's options, the launcher, the sessions, page candidates,
  imports and the record channel, whose socket also takes the workers' run connections.
- `build.mjs`: writes the five files of `dist/` and the Runs window's page.
- `tests/`: the Vitest suites; `tests/lsp.test.ts` drives the server as a client does, against a stub instance.

## Protocol

### Clients and versions

The protocol of `src/protocol.ts` has two clients, and each bundles its own copy of the service:

- The VS Code extension: `apps/vscode/build.mjs` copies the five files of `dist/` and `runs-window/` into the
  extension's `dist/`. The extension imports the protocol's types from `@piwitests/editor/protocol`.
- The JetBrains plugin: `apps/jetbrains/build.gradle.kts` packs the same files into the plugin's `server/`.
  `Protocol.kt` mirrors the protocol for lsp4j.

`@piwitests/editor` is private (`"private": true`): it is never published, and nothing else starts the service. A client
therefore always talks to the service of its own commit. The protocol changes in one step, with both clients, and keeps
no compatibility path. The command ids of `PiwiCommand.command` are the exception: users' keybindings and settings name
them, so renaming one is a breaking change for users, announced as one (`proposals/1.0-stabilization.md` leaves the
editor service experimental after 1.0).

What does cross versions is what the service talks to, since each is installed on its own:

- **The instance.** A route or a field an older instance lacks has a fallback. The fields of the runs laid over are
  optional; an instance without `selections?resolve=true` or `test-cases/facets` is read the old way; one that ignores
  `run` or `origin` in `branch-failures` is detected; a 404 on the event stream or on the coverage route turns that
  feature off for a while.
- **The project's `@piwitests/reporter`.** It reads the environment the service puts on a test run: `PIWI_ORIGIN`,
  `PIWI_ORIGIN_REF`, `PIWI_PAUSE_AT`, `PIWI_RUN_CHANNEL`, `PIWI_RECORD_CHANNEL`, `PIWI_COVERAGE_SERVER`,
  `PIWI_COVERAGE_BROWSER`. Breakpoints need a reporter from `PAUSE_REPORTER_VERSION` on, and the service warns about an
  older one. On the run channel (`@piwitests/core/run-channel`), a worker's `run-attach` lists the intents and queries
  its reporter takes (`takes`), and the service refuses any other; a control the reporter does not take comes back as a
  `notice`. It also lists the stops it holds for an editor that shows them (`holds: ['failure']`), which the service
  answers first with `attached` naming those it shows, sent only to a worker that listed them, since an older reporter
  answers a message it does not know with a `notice`.
- **Piwi Picker.** The browser extension reads the hub's messages with `parseHubMessage` of `@piwitests/core/run-hub`,
  field by field, and leaves aside a message it cannot read, so the hub sends only what fits those limits
  ([The hub](#the-hub)).
- **The desktop app.** The service reads its discovery file and passes it jobs (`@piwitests/core/desktop-job`). An app
  too old to take jobs answers 404 (or 400 to a Flake Lab job), which the service reports.

### Requests and notifications

`src/server.ts` wires the protocol. Beside the LSP features (diagnostics, quick fixes, hover and completion), it handles
the custom messages of `src/protocol.ts`:

- **Requests**, from the client:
  - files and tests: `piwi/fileSummary`, `piwi/testsForFile`, `piwi/testAt`, `piwi/testItems`, `piwi/testRuns`, `piwi/testCard` (a test's card from its history, `src/test-card.ts`), `piwi/coverage`,
    `piwi/coverageFiles`, `piwi/coverageTests`;
  - runs: `piwi/runArgs`, `piwi/runSelection`, `piwi/followCommand`, `piwi/selections`, `piwi/runStatus`,
    `piwi/refreshRun`, `piwi/runId`, `piwi/environments`, `piwi/setEnvironment`;
  - CI runs: `piwi/ciWatch`, `piwi/ciLetGo`, `piwi/ciControl`;
  - run control: `piwi/runControl`, `piwi/pausedPage`, `piwi/pageView`, `piwi/laneView`, `piwi/lanePin`,
    `piwi/pageInput`, `piwi/driveStop`, `piwi/pickAt`, `piwi/stopAction`, `piwi/stopRequests`, `piwi/locatorAtCaret`, `piwi/hub`, `piwi/stopBind`,
    `piwi/shareRun`, `piwi/answerAsk`, `piwi/agents`, `piwi/runsWindow`;
  - failures: `piwi/failures`, `piwi/agentContext`, `piwi/trace`, `piwi/screenshot`, `piwi/applyPick`;
  - connection: `piwi/status`, `piwi/refresh`, `piwi/desktop`, `piwi/mcp`;
  - desktop jobs: `piwi/desktopJob`, `piwi/shareDesktopJob`;
  - recorder: `piwi/record`, `piwi/stopRecording`, `piwi/recordingCommand`, `piwi/pageCandidates`, `piwi/recordPlace`,
    `piwi/renderSteps`, `piwi/newTestFile`.
- **Notifications from the client**: `piwi/setCredentials`, `piwi/setBaseline`, `piwi/commandStarted`,
  `piwi/commandEnded`, `piwi/declineRecord`, `piwi/setRunBreakpoints`, `piwi/setBreakpoints`, `piwi/setRunPairing`.
- **Notifications from the service**: `piwi/statusChanged`, `piwi/runStatusChanged`, `piwi/failuresChanged`,
  `piwi/coverageChanged`, `piwi/testItemsChanged`, `piwi/runEnded`, `piwi/notice`, `piwi/desktopJobChanged`, `piwi/recordingChanged`,
  `piwi/recordRequested`, `piwi/runSessionChanged`, `piwi/runTest` (each test as a worker begins and ends it, with
  whether it ended with the status it was expected to end with, `ok`, a worker that left mid-test ending it
  `interrupted`, which the JetBrains plugin draws as a test tree), `piwi/ciSessionChanged`, `piwi/ciFrame`, `piwi/ciLayer`,
  `piwi/stopCode`, `piwi/pageFrame`, `piwi/laneFrame`, `piwi/laneLayer`, `piwi/runningLine`, `piwi/shareWindowChanged`,
  `piwi/askToWatch`, `piwi/openRunsWindow`. A `piwi/notice` an editor client may hide carries a `key` (`NOTICE_KEYS`): one that comes unasked,
  may come again and hides nothing the developer must hear, so never an agent's action or a run that was lost. The
  desktop app and Piwi Runner hear no key. `NOTICE_KEYS` also holds the VS Code extension's own `picker-inserted`, its
  confirmation of what Piwi Picker inserted, which the service never sends.
- **The status item's alarm** is the service's (`RunStatus.alarm`, `statusAlarm`), as the credentials'
  `statusBarAlert` chooses: with `new`, the default, a test a run of this editor failed (an overlay of `ownRuns`) that
  did not fail on that project in the baseline (`isNew`) and that the baseline failed on no other project (listed from
  it, failed again, or fixed since), while the service runs (`ownRuns` lives in memory), until a run
  fixes it; with `any`, any failing test; never with `never`. A teammate's run and a CI run never raise it.

The initialization options (`InitializationOptions`) carry the credentials, `runControl` when the client shows and
answers the stops of the runs it starts ([Stops no pause bar shows](#stops-no-pause-bar-shows)), and `stopCode` when it
writes the code from a stop ([Code from a stop](#code-from-a-stop)), `stopsRuns` when it stops a run it started as
another tool asks (`piwi/stopRun`), as both clients do, `startsRuns` when it runs a command the service built for an
agent (`piwi/startRun`), `runningLine` when it marks the line of the call each lane's running test is in
(`piwi/runningLine`, [Controls, breakpoints and the paused page](#controls-breakpoints-and-the-paused-page)),
`runsWindow` when it opens the Runs window's page ([The Runs window's page](#the-runs-windows-page)), and `agents` for the agents' MCP server ([Agents](#agents)). The service sends a client two
requests: `piwi/stopRun`, for which VS Code ends the run's task, the JetBrains plugin its process, and the answer
(`RunControlResult`) refuses a run the client did not start; and `piwi/startRun`, whose answer says whether the client
started the run.

A summary line or a quick fix names a client command to run. The summary lines use those of `PiwiCommand.command`
(`piwi.openInDashboard`, `piwi.runTests`, `piwi.openTrace`, `piwi.openScreenshot`, `piwi.runCommand`, `piwi.copyText`,
`piwi.desktopJob`), and a quick fix also uses `piwi.copyAgentContext`. Both clients implement each one.

### What the clients render

- `piwi/fileSummary`: natively, as CodeLens in VS Code and Code Vision in the JetBrains IDEs.
- `piwi/runStatus`: in the status bar.
- `piwi/failures`: as a tree, in both editors. The JetBrains IDEs' LSP client highlights open files only, so in those
  IDEs the tree is the only place the failures of the other files show.

`piwi/runId` reads a run id typed for **A run by id…** (`118`, `#118`): 1 to 2147483647, the range of an instance's run
ids. `piwi/agentContext` answers the block that **Copy context for agent** copies: for a failure the view names, or that
a test's action list (`piwi.copyAgentContext`) names once picked.

### The failures answer

`piwi/failures` says which state the view is in, with its sentence (`view`, `failuresView`): failures; none in a run
read (`clear`); an instance that does not answer (`unreachable`); a desktop app that did not prove it holds the token
(`desktop-unproven`); an instance that refused the key or asked for one (`refused`); an instance named and not read yet
(`loading`); no run for a connected context, the project's or the baseline chosen (`norun`); no project chosen or found
(`no-project`); no connection (`disconnected`), in that order, so a workspace with one context down still
reads clear when another read its run. Both clients show the sentence and link their actions for the state.

Each item of `piwi/failures` carries:

- its spec relative to the config, its test, its cluster, its owner, its Playwright project, its duration and whether
  it is new;
- the folder of its Playwright config (`root`), which a run of its test takes (`RunTestsArgs.root`), whatever file the
  failure shows in.

When one context alone has something to show (a run, runs laid over none, or failures), the answer also carries that
context's:

- baseline run (`run`) and the runs laid over it (`overlays`);
- baseline choice and its label (`baseline`);
- time of the read (`updatedAt`). A change of `updatedAt` alone sends no `piwi/failuresChanged`.

The answer always holds:

- `tree`: the tree both clients draw (`failuresAnswer` in `src/failure-tree.ts`): the run, the runs laid over it, the
  failures grouped as the last `piwi/failures` asked (`grouping`), and the run's flaky tests under `Flaky in this run`
  (the instance's `flaky`, each placed at its `test(…)` line as the spec stands, its leaf carrying `uri` and `line`;
  none from an instance that sends none). A flaky leaf says Flake Lab's rate (`flakeRateText`) and carries `actions`:
  its Flakiness tab, then the commands of its Flake Lab lines (`flakeLabLines`), which the clients offer in its menu
  (`flakyTestLab`, built once per Flake Lab read, so placing the failures again on an edit reads no file). The service
  keeps that grouping for what it pushes.
- `runLabel`: the run as the tree's root names it.
- `failing`: how many tests still fail.
- `rerun`: what **Re-run the failing tests** runs.

A client adds a run's age and its own run in progress.

When several contexts have something to show, the tree holds one `context` node per context, in the contexts' order.
That node shows the context's folder (as `contextLabel` in `src/workspace.ts` names it, also `label` in `piwi/status`),
its project and counts, its `root`, and its run's `url`. Under it is that context's tree, or its run alone when it has
no failure. The key of a node under it is the context node's key and its own, on two lines. In that case:

- `run`, `overlays` and `baseline` are left out, `runLabel` is null, and `updatedAt` is the latest of the reads;
- the `run` node names its context too (`root`), so a client runs a context's failing tests (`rerun` with that `root`),
  chooses its baseline, and shows the editor's own run in progress on the right run.

### Instance status

`piwi/status` says what keeps a context from the instance's data (`problemKind`):

- `not-configured`: no instance is named;
- `no-project`: no project is chosen or found;
- `refused`: a key is missing or refused;
- `desktop-unproven`: the desktop app answered without proving it holds its token (an app older than the proof, or
  another program on its port), so the token is not sent: the person restarts or updates the app;
- `unreachable`: the instance did not answer, or answered with an error.

A client thus tells an instance that did not answer apart from a missing connection. While an instance does not answer,
the contexts are read again 15 s later, then after twice as long each time, up to the refresh's pace
(`retryUnreachable`, `UNREACHABLE_RETRY_MS`).

## Runs and failures

### Latest run and baseline

The service reads a context's latest run again:

- whenever a run ends;
- whenever `HEAD` moves, by a checkout or a commit
  ([Connection order and watching `HEAD`](#connection-order-and-watching-head));
- on the poll ([Run streams and polling](#run-streams-and-polling)).

The default baseline is the ladder: the latest complete run of the checked-out branch (the default branch on a detached
`HEAD`); while that branch has none, the default branch's; else the newest run of any branch. `piwi/runStatus` names the
branch read (`branch`, `PiwiContext.runBranch`) and the branch checked out (`checkedOut`).

A client may choose another baseline per context (`piwi/setBaseline { root, choice }`, `PiwiContext.baseline`):

- a branch's latest complete run;
- a run by its id (`branch-failures?run=`; a 400 or a 404 means no run);
- a developer's own runs only (`branch-failures?origin=local` on the checked-out branch): the newest complete local run,
  else the local runs alone, with `run: null`.

A choice is read once: a branch or a run with no data reads nothing else.

The client keeps the choices on its machine. It sends them in `EditorCredentials.baselines`, in the initialization
options and in every `piwi/setCredentials`, so a restarted service has them. Credentials without `baselines` leave the
choices as they are. Credentials with `baselines` replace them all, and a context they do not name goes back to the
ladder.

`piwi/runStatus` carries:

- `baseline`: the choice and its label (`baselineLabel` in `src/context.ts`): `CI run #120 on feature/x`,
  `your local runs only`, `release (no run)`;
- `branches`: the branches a baseline can be chosen from, the default branch first, then those of the locator index.

`piwi/failures` carries the `baseline` of the context it shows.

### Failure diagnostics and runs laid over

The failures of the latest run are published as `ci-failure` diagnostics in every file they point to, merged with the
analysis of the open documents: `publish` sends a file's two sets as one, under the URI the client opened the file with
(`file:///c%3A/…` on Windows), else `pathToFileURL`'s, and an empty set under the form it was sent under before, since
a client keeps one set per file. Their severity is the one `EditorCredentials.failureSeverity` chooses (`error` when
absent; `failureSeverity` in `src/server.ts`), except that:

- a failure of a run on another branch than the checked-out one is a warning at most;
- a failure whose line was edited since its run is an information.

`off` publishes no diagnostic, while `piwi/failures`, `piwi/fileSummary` and the hover still give the failures.

The instance lays over the baseline the runs of its branch finished since, whole or partial
(`branch-failures?overlays=1`): a test re-run from the editor, `piwi run`, the desktop app. It does so per test and
Playwright project, and the newest result wins:

- A failure may come from a later run (`source: 'overlay'`). Its label is `local run #N` when that run did not run in CI
  (as for a failure of a baseline that did not), and `your run #N` when the editor started it.
- A failure a later run passed moves to `resolved`, which publishes no diagnostic. Its test's line says
  `fixed locally in run #N` with `status: 'passed'`, `piwi/failures` lists it as `fixed-locally`, and `piwi/runStatus`
  counts it in `resolved`, beside `failingTests` and `overlays`, which the status bars show.

### Failures that follow the edits

A failure follows the edits made since its run (`placeLine` in `src/analysis.ts`, through the hunks of `diffLines`). Its
lines, as the run reported them, are placed on the files as they stand, saved or not. That covers:

- its diagnostic and `TestFailure.line`;
- the reason and **Run with Piwi** lines above it;
- the hover's call chain;
- its `piwi/failures` item.

The diff starts from the files as the run saw them:

- For a run that ran in CI: the files of its commit (`committedTextAt` in `src/workspace.ts`,
  `git show <commit>:<path>`). Each is read once per commit and path, and kept while the latest run stays the same
  (`PiwiContext.textAtCommit`).
- Otherwise: the files as saved when the service first placed the failure (`PiwiContext.failureAnchors`, by execution).
  This covers a run on a developer's machine (which ran their files as saved), a run without a commit, a commit the
  repository lacks, and a CI run until its commit's file is read.

Every failure has the code `ci-failure`, which D25 freezes; a failure of a developer's own run says so first in its
message (`Local failure: …`, `Local failure, edited since your run #42: …`), as its hover does on a line no
diagnostic of the failure is on.

A failure whose line changed since its run:

- is an information, `Edited since run #120: …`, with `data.edited`;
- has **Run with Piwi** (`piwi.runTests`) first among its quick fixes, the only failure that has it there;
- has `state: 'edited'` in `TestFailure` and in `piwi/failures`;
- shows `✎ edited since run #120` above the line.

The line above a failing line says `✗ Failed here`, and the headline after it only where no diagnostic on that line
gives it (`TestFailure.diagnosed`: the diagnostic of the test's failure on any project is on that line, and
`failureSeverity` is not `off`). The hover of a failure whose diagnostic is under the pointer (within its range, where
an editor shows it) gives its error, call chain and known issues, the failure's page (`Open in dashboard`, with the test
and the run when several failures share the line), then its screenshot: the diagnostic beside it says what failed, in
which run and why. It finds that diagnostic whichever form of the file's URI the client sent. Every other failure of the
call chain, and one hovered outside its diagnostic's range, leads with what failed, the run and the headline. VS Code's Testing view leaves the headline out of the failure's
message the same way. VS Code asks for the lenses again as it hands new credentials.

A failure whose test left its spec publishes nothing: its `test(…)` call was in the spec the run saw, and is not in the
spec as it stands.

The failures are placed again on the timer that analyzes an edited document, and when a commit's file arrives.
`piwi/failuresChanged` carries the `piwi/failures` answer whenever a line or a state changed.

### File summary and the test at a position

The summary's lines are filtered once for both clients by the person's choice (`EditorCredentials.codeLens`,
`lensesShown`): every line; with `problems`, a failure's reason and Run with Piwi and a file's uncovered changes alone
(`SummaryLine.problem`); with `off`, none. A test's line, its gutter mark, always stays. A spec's locator line whose only
test is the one whose call holds it is left out (`locatorLineTellsMore`), and `EditorCredentials.locatorWarnings` false
leaves out the brittle locators' diagnostics.

On a spec, `piwi/fileSummary` gives each test's line:

- its latest result (`status`), which the clients draw in the gutter;
- its summary (`title`), the mark's tooltip after `Piwi:` in both clients: the latest result and the run it is from,
  named as the failure's other lines name it (`testVerdict`: `running in your run #130`, `failing in run #124 on main`),
  or the catalog's result, which names no run (`didn't run in its latest run`, `flaky in recent runs`, `never run`), in
  the dashboard's words (`statusWords`, held to `formatStatusLabel` by
  `apps/application/tests/unit/status-words-drift.test.ts`), then the pass rate, quarantine, flaky score and selections;
- the test's id (`testCaseId`), which VS Code's gutter hover runs;
- the line its call ends on (`endLine`, found with `callEndLine`), for the background the clients draw over a failing
  test;
- what its gutter offers (`actions`, `testActions` in `src/analysis.ts`), in its groups, each named for the separator
  before it (`section`): Run with Piwi and Verify ×3 with Piwi, which name the client's own action at the test's line
  (`TestAction.kind`), and Debug with Piwi between them (`kind` `debug`, run once the files are saved): for a failed
  test the dashboard's Debug in my editor run (`debugRunOf`: named by its describe blocks' titles and its own as the
  spec spells them, stopping once at the line of the spec it failed through, offered only where `checkedDebugRun` and
  `debugTest` take it), else a headed run holding its failures; then the failure's trace and screenshot when it failed and
  the test in the dashboard, the failure's context for an agent, then the line's Flake Lab commands. A failure of
  `piwi/failures` carries the same debug run (`WorkspaceFailure.debug`), stopping at its own line, for **Debug with
  Piwi** on its node, with its test's `test(…)` line (`test`) and its Verify ×3 run (`verify`), all from the one test of its
  spec titled as it failed (`failureTestActions`).

Every code action the service answers carries Piwi's name, its words after it starting lower-case (`piwiActionTitle`:
`Piwi: heal with getByRole(…)`), or names Piwi itself and stays as it is (`Run with Piwi`); the clients'
recorded-locator fixes read the same (`Piwi: use getByTestId('pay')`).

`piwi/testAt` answers, for a position of a spec:

- where the `test(…)` call spanning the position's line starts (`testCallAt`, over `testCalls`), as Playwright's
  location filter takes it: `location`, such as `tests/checkout.spec.ts:42`, relative to the config's folder, in the
  text as it stands;
- the catalog's test of that call (`caseOfCallOrTitle`): the case of its title in the same `test.describe(…)` blocks
  (`caseOfCall`), else, when a block around it is titled by a template literal holding `${` or by a variable or an
  expression (`suiteUnread`), the only case of its title in the spec; with two or more of that title, none. A test
  whose blocks all read literally and that has no case of its own (a new test) gets none. The `timeout` diagnostics
  match their test the same way;
- the spec's tests: those Piwi knows (`casesOf`), and the spec as a location without a line (`location`), which
  **Run this spec** and the spec's lens run, so every test of the file runs as saved, generated or not yet known.

**Run the test at the cursor**, **Verify the test at the cursor ×3** and **Run this spec** run them. A file that is not
a spec under a context's folder answers nulls, and a test Piwi does not know answers a location alone.

### Test items

`piwi/testItems` answers the test tree, for a client's own test tree (VS Code's Testing view): per Playwright config,
its nodes (`configTree` in `src/test-tree.ts`), folders, specs, describe blocks, tests, and a node per project under a
test that runs in several, then the **Not in this checkout** group. A node's id holds no URI: a spec's is its config's
folder and its path, so an id stays whichever source gave the node, and in both editors' spellings of a URI.

**The listing** (`src/test-listing.ts`) is where the tests come from: `playwright test --list --project=*` with the
project's own Playwright and Node, run with `piwi-use-reporter.cjs` and `PIWI_LIST_TESTS=1`, which prints the tests
Playwright lists (`PIWI_TESTS`: each test once per project, with Playwright's id, its location, its titled describe
blocks with their lines, and its tags) and each error it reports while it loads the specs (`PIWI_ERROR`). `--project=*`
lists every project, one with `default: false` (Playwright 1.64) too. Each listed test says whether its project runs
only when `--project` names it (`onlyNamed`): `default: false`, read from the config's internals under its
`configInternalSymbol` as `FullProject` has none (no project is where they cannot be read), and no project a run without
`--project` runs depends on it or has it as its teardown, which Playwright would run with that one. The reporter tells
the projects apart, not their names, so of two projects of one name only the tests of the one left out are named; the
tree keeps their Playwright ids (`onlyNamedIds`). A config with `projects: []`, which `--project=*` fails ("No projects
matched"), is listed without it. `TestListings` keeps each config's last listing:

- the first `piwi/testItems` of the whole tree lists every config not listed yet; a config nobody asked the tree of is
  never listed;
- a listed config is listed whole again when a file it reads changed (`configFingerprint`, checked on every change the
  client watches) and on `piwi/refresh`; a spec saved, created or deleted is listed alone, a burst of them together
  (`WATCHED_FILES_MS`), past `MAX_SPECS` the config whole. The service asks the client to watch the scripts
  (`workspace/didChangeWatchedFiles`, registered when the client takes dynamic registrations);
- one listing runs per config at a time, and what is asked meanwhile runs after it, merged;
- a spec is named by its whole path and by its `file:` URL, which Playwright also tests on Windows (`specFilter`), with
  the file system's case (between slashes, which Playwright reads as written, except on Windows and macOS), so no
  other spec loads with it;
- Playwright lists nothing once one spec does not load, so the listing runs again without the specs that failed
  (`excludingFilter`, by the same two spellings), and keeps why each failed (`broken`); an error the retry cannot place
  on a spec (in a module a spec imports) leaves no test listed, and fails the listing as a whole. A listing that fails as a whole (Playwright missing, a config that throws, `LIST_TIMEOUT_MS`) keeps the last listing and
  says why (`TestListing.error`);
- a listing of some specs keeps their tests alone; a test of a spec outside the config's folder is left out, as everywhere in the service;
- once a listing ends, the whole tree is pushed (`piwi/testItemsChanged`) when it differs from the last one sent or
  answered.

**Each spec** takes its tests from the listing while the listing has seen it as it stands: saved (no open document
whose text differs from the file's, line endings aside: `sameText`), listed since it last changed on disk, and loading. Its tests are then one per
title in its describe blocks, with each project's Playwright id, at the line their call starts on, ending where the
spec's text says the call there ends (`listedTests`). Otherwise its tests are read from its text (`textTests`:
`testCalls` in `src/analysis.ts`, each `test(…)` call, one a line, a `test.skip(…)`, `test.fixme(…)` or
`test.fail(…)` only with an argument after its title (`test.skip('reason')` marks the test it is in), a line starting
with `//` read as blank, a title written on the call's line or on the first line of code below it, with the titled
`test.describe(…)` blocks around it), each with the projects of the listed test of its titles: a loop's tests are one
test until the listing sees the spec again. Each test comes with the catalog's case of its title in those blocks
(`caseOfCall`), its location, its latest result and its failure, as `piwi/fileSummary` gives them: both read them from
`specTests` in `src/server.ts`.

**The specs answered**:

- with a listing, the specs it holds, a spec of the catalog created since it ran (one Playwright has not listed yet),
  and the open specs `uris` names;
- before a config's first listing, or for one never listed, the catalog's specs the workspace holds
  (`PiwiContext.allCases`: the whole catalog, a thousand cases a request and ten requests at most, read once per
  refresh, each stored path found as a run's path is, `resolveReportedFile`, under the context whose folder holds it)
  and the specs `uris` names (`casesOf`), known to the catalog or not;
- with `catalog` false, the specs `uris` names alone, each with the folders above it, which the client puts in place in
  the tree it holds.

**The Not in this checkout group** holds, once a config is listed, the catalog's tests that no test of the checkout
is: those of a spec the checkout does not hold (placed once, under the first config reading the project), and those of
a spec the listing gives as it stands that none of its tests is (deleted or renamed here, or another branch's). Its
nodes are not `runnable`.

### Test runs

`piwi/testRuns` turns the nodes a client picked in the tree (and a config's node, `CONFIG_NODE` and its folder) into
`RunTestsArgs`, read from the tree as it stands (`nodeRuns` in `src/test-tree.ts`). Each node runs by the narrowest
filter Playwright takes for it, so a run needs no instance and a group is one argument, not its tests':

| Node             | Filter                                                                                                                                                                                                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A config         | none (`RunTestsArgs.all`): `npx playwright test`                                                                                                                                                                                                                                            |
| A folder         | its whole path, then `/.` (`folderFilter`: `^/repo/e2e/tests/cart/.`), as Playwright reads a filter that starts and ends with `/` as `/…/` syntax                                                                                                                                           |
| A spec           | its whole path (`^/repo/e2e/tests/cart.spec.ts`)                                                                                                                                                                                                                                            |
| A describe block | `file:line` of where it starts, which Playwright reads as every test of the block; by its tests' when its line is not known (read from the spec's text)                                                                                                                                     |
| A test           | `file:line`; when its line holds others, as a loop builds them, its spec's name, describe blocks and title too (`--grep`, `titlePattern`), without the others of the line that matches (`--grep-invert`), in a run of its own; with the others when two titles of the line match each other |
| A project's node | its test's, in that project alone (`--project`)                                                                                                                                                                                                                                             |

A test runs only when named when the listing names it so in every project it runs in (`onlyNamedIds`; a test the
listing gives no project, one written since, goes by its spec's other tests). A node holding only such tests runs with
`--project` naming their projects (a config whole too), `--project=` for an unnamed one, which Playwright reads as the
projects with no name. A node holding both runs as Playwright runs it without `--project`, a test of both kinds of
projects in the others, and the named-only tests under it run apart, in a run per set of projects, each by the widest
node holding none of the others: a spec of such a project whole, else the test's own filter. So no picked test is left
to a command that does not run it, which the Testing view, counting a test with no result as passed on a 0 exit, would
show green. A setup or teardown project with `default: false` that a default project depends on is no such project:
without `--project` Playwright runs it whole beside a project that depends on it, else the tests of it a filter takes,
so it never runs in a second command. A project's node of a named-only project reads `(only with --project)` after its
name (`ONLY_NAMED`). The clients start the runs of one pick one after another, each once the one before it ended
(VS Code's `untilRunEnds`, JetBrains' `PiwiRunSessions.untilEnded`): runs in one folder share its output folder and its
web server. A run a client names without projects (Run this spec, the test at the cursor, a failure's run by its test
id, a saved selection, an agent's `run_start`) takes the rule from the listing (`namedProjectsFor`, `namedProjectsAt`),
on the locations its filters name: with a test there that runs only with `--project`, the command names its projects
and the other tests' default ones, as one command names one set for all. A listing that runs is waited for, and a spec changed
or moved since the listing and not in it is listed first (`TestListings.settled`, `LIST_FIRST_WAIT_MS` at most in all);
a config never listed, or with no listing, names none.

A node holding one the client excludes runs by its children's filters; a node that is not `runnable` runs nothing.
Every location is written by `locationArg`, from the config's folder as the file system spells it: its whole path,
anchored at its start (`^/repo/tests/cart.spec.ts:3`), as Playwright matches a file filter, a regular expression,
anywhere in a spec's whole path (`tests/cart.spec.ts` alone would also take `e2e/tests/cart.spec.ts`, and `tests/cart/`
`e2e-tests/cart/`). On Windows its `file:` URL's spelling is an alternative
(`^(?:C:/repo/my cart.spec.ts|file:///C:/repo/my.20cart.spec.ts):3`), which Playwright tests up to 1.62. The end of a
spec's path is not anchored, as `$` is a character a shell expands: `cart.spec.ts` also takes a `cart.spec.tsx` beside
it. The filters of one config, set of projects and titles make one run, split where its locations, as
written, would pass 8,000 characters (`cmd.exe` stops at 8,191), never widened to tests that were not picked.
`--grep` matches a test's project, spec and its tags, each describe block and its tags, title and tags joined by
spaces, case-insensitive: a title is matched within that line's tests alone, after its spec's name and describe blocks,
each followed by any tags (`TAG_GAP`), so neither matches it, and `titlePattern` writes it as `specPattern`
writes a path, a backslash and a control character as `.` too. `piwi/runArgs` takes the new fields: `all`, `projects`, `grep`,
`grepInvert`, and a folder or a spec the listing holds in `locations`, whatever its name.

### Failure lines and Flake Lab lines

A failing test's line also carries `failure`: the line of the test that its error's stack goes through. The instance
sends the stack's frames and the message in `branch-failures`. Above that line, the failure's mark, **Run with Piwi**
(`piwi.runTests` with the test's id) are ordinary summary lines; its screenshot and trace are among the test's actions
(`testActions`). The hover on any line of
that stack shows the message and the call chain.

A flaky test's line also carries the Flake Lab lines (`flakeLabLines`, from `GET /api/projects/:id/flake-lab`):

- its flaky N% (the share of its recent runs that failed or passed on a retry) and top suspect;
- the `piwi flake` commands, run through `piwi.runCommand` as runs nobody attends (`follow`,
  [The editor's own run](#the-editors-own-run)). A command carries `--server-url` only when, run from the config's
  folder, it would find another instance or none (`withServerUrl`);
- while the desktop app runs beside a team instance, the reproduction as a desktop job (`piwi.desktopJob`, kind
  `flake-lab`).

### Run streams and polling

Runs are pushed, and the poll is the fallback (`src/run-stream.ts`, `src/run-watch.ts`).

One server-sent events stream per instance and key (`GET /api/stream`, `InstanceStream`) says when a run of a context's
project starts or ends. The contexts that read the instance with that key share it. When it drops, it is opened again:

- after 1 s, then twice as long each time, up to a minute;
- every five minutes after a 404 (an instance without the route);
- after a 401 or a 403, only on the next refresh: the periodic one, or the one new credentials bring.

A connection that brings nothing for 45 s is opened again: the instance sends a heartbeat every 15 s.

One run's stream (`GET /api/test-runs/:id/stream`) is one connection per instance, key and run, whoever follows the run
(`RunStreams`): a context's run in progress, another context's, a CI session. A follower that joins a stream already
open has it opened again, so its catch-up reaches every follower, which reads it again as after a dropped connection;
the stream closes with its last follower. A context opens its run in progress's stream only once the run runs: an
`initializing` run's stream sends the run's status and closes, so the context waits for the run's `run-started` on the
instance's stream, or for a read that finds it running. A read the run's `run-started` asked for finds it running
whatever it answers (it may share a read asked for before the event), and a read that says a status the live run has
passed (`initializing` after `running`) changes nothing.

Half a second after a run ends, the context reads its latest run again; runs that end together are read once. The poll
reads it besides:

- every five minutes while the instance's stream is connected;
- otherwise every minute, or every 15 seconds while the latest run read is still in progress;
- every 15 seconds while a run is `live`, connected or not (that run's own stream may have closed for good).

`stream` and `updatedAt` in `piwi/runStatus` show the state. The next poll counts from the latest read of the run,
whatever made it (`dueAt` in `src/server.ts`). A read that finds the same runs and failures places no failure again: it
moves `updatedAt` alone.

### Runs in progress and the run verdict

A run in progress is `live` in `piwi/runStatus` when it runs on the branch the context reads or on the checked-out
branch, or when it is the editor's own, wherever it runs. It is counted through its own stream
(`GET /api/test-runs/:id/stream`). The client hears of it at most once every 300 ms, and that notification places no
failure again (`progressed` in `RunWatchOptions`). `live` goes back to null in the notification that brings the
failures read once the run ended. A run the editor did not start says where it comes from, by its origin's kind
(`LiveRun.from`, `FROM_WORDS` in `src/run-watch.ts`: `from the desktop app`, `on a developer's machine`), which both
clients put in the status item's tooltip; a CI run and one that names no origin say nothing.

Until then, the tests its stream begins (`test-begin`) and ends (`test-completed`) are kept in
`PiwiContext.liveTests`. An event names its test by its id, else by its title and suite path in its spec, looked up in
the catalog; a title the catalog cannot tell apart names no test (`catalogCaseOf`). A test shows `running`, then its
result:

- a pass after a failed attempt is flaky;
- a test on several Playwright projects shows the first of running, failed, flaky, passed, skipped.

`piwi/fileSummary` gives that result as the test line's `status`, and `piwi/runStatus` gives it in `liveTests`, so the
clients draw the files again. A CI run's (`LiveRun.ci`) is never a test line's `status` (`lineLiveState`): the line keeps
its own result, and its title names the CI run after it (`passed in its latest run · running in CI run #130`).

The runs the service follows tell a test's line more (`src/own-run-tests.ts`, `OwnRunTests`), by the test's spec and
titles, so an edit since the run started moves nothing. A test running or standing at a stop of one of them, from the
run sessions, takes its line before the instance's stream does: `running`, `paused` at a stop (`paused, line 14, in
your run`), `failed` while its failure is held. Its results, as each worker's `test-end` says them and read against
the status the test was expected to end with (a `test.fail()` test passes by failing and fails by passing), show only
for a run that names no page on an instance (`RunSession.page`), whose results no stream brings: while it runs, then until
another run of its config begins or the context reads a newer latest run (`forget`), the newest run's result first. Such
a result in place of a failure the instance read drops that failure from the line. A test the catalog does not know
gets a line of that state alone. `piwi/runStatus` gives these tests in `runTests`, each with its line's words so a new
stop counts, at most every 300 ms, which the
clients compare as they compare `liveTests`; the JetBrains plugin draws again the specs they name, whether or not
their tests showed a result before. A config no instance reads gets its specs' test lines from these states alone
(`ownRunSummary`), and `piwi/runStatus` names its tests in the result's own `runTests`, by config folder, as its
`contexts` leave it out.

The stream's `test-stuck` (once per attempt, `elapsedMs` and `usualMs`), `test-stopped` and `test-resumed` name an
attempt as its `test-begin` did (`attemptKey`: title, place, browser, repetition). A running attempt the instance said
may be stuck, while it does not stand stopped, makes `PiwiContext.liveStuck`: its test's `LiveTest.stuck` and line say
`Stuck? running over 4 min, usually 40 s`, and `LiveRun.stuck` counts them.

Once a run of the editor's own, or a CI run of the branch the context followed (`LiveRun.ci`, kept in
`RunWatch.ciFollowed` from its start), ended and its context read the latest run, `piwi/runEnded` says once what the
run changed (`runVerdict` in `src/run-watch.ts`, from the failures read before and after). It carries who started it
(`origin`: `editor`, `terminal`, `runner` or `ci`, with the CI run's `branch`), the ref of the command that started
the run while the service keeps that command (`RefWatch.carried`), the run's counts, and:

- `fixed`: the tests failing before that it passed; for a CI run, those the baseline it replaced failed, once it is the
  baseline;
- `stillFailing`: the tests it failed again (failing before in another run, or not new on the instance's word);
- `newFailures`: the tests it failed that were not failing before;
- `endedAtStop`: how many of the skipped were ended at a stop (End the test), as the run's own process counted them
  (`RunSessions.endedAtStopOf`, which keeps the count of the latest runs that ended), absent for none;
- `verdict`: what both clients show, in words (`verdictWords`): the run it names (`run #124`, `run #125 in a
  terminal`, `run #126 in the IDE's test runner`, `CI run #130 on feature-x`), what it changed (`1 of 3 CI failures fixed, 2 still failing (…) · 1 new failure (…)`, for a CI run
  `2 fixed · …`), else its counts, or how a run of each test several times went; whether something fails, whether it
  is said whatever the client's run notifications setting (a repeated run), and its actions' ids (`failures`,
  `dashboard`, `rerun`). The clients add their own setting's actions, and leave a CI run's unsaid while their run
  notifications' scope is the editor's runs alone.

`piwi/refreshRun` reads the runs alone, not the indexes `piwi/refresh` reads.

Both clients' status items show one line of the runs the editor follows, composed here (`runLine` in
`src/run-line.ts`, `piwi/runLineChanged`, sent after a session's change is heard and when the window's share changes,
only when it differs): where a test stands stopped (`held at its failure · checkout.page.ts:12`, `2 tests stopped`), or
the call a pausing test waits in, then the share and its views, then how far the runs are (`run #78 · 3 of 9 · 1
failed`, `countWords`), with the state the client draws a glyph for, the stops that wait for the person
(`RunLine.calls`), which the item marks until they are answered, and when a pausing test began waiting
(`RunLine.since`), which the clients count.

A stop calls for the person's attention (`RunStop.calls`, `RunSessions.view`) when it is a test held at its failure
or stopped at `page.pause()` in a run launched here: never a desktop app's job in its own checkout (its window calls),
a stop an agent asked for or drives, or a failure held because an agent turned Hold failures on. Each client calls
once per stop while it is out of sight.

### CI runs of the branch

A CI run of the branch a context reads, or of the checked-out branch, is a read-only session while it runs
(`src/ci-sessions.ts`, `piwi/ciSessionChanged`): the clients list it beside their own runs, and mark the call each of
its running tests is at as a CI position, never as a stop. No request acts on it but **Let it go** on a test held at
its failure ([Watching a CI lane](#watching-a-ci-lane)): no control, share or hold.

- **Found** as the instance's stream announces it (`RunWatchOptions.runStarted`), and as the context reads it in
  progress: its latest run (`origin` `ci` or `ci-rerun`), its run in progress (`LiveRun.ci`). A run is a CI run's by its
  origin, else by the CI it names (`isCiRun`). A run that ended, or that a newer run took the place of, is not
  followed again, whatever a read from before says; one whose context read another branch, key, instance or project
  is followed again once a context reads it in progress again.
- **Once**, whatever reads it: the first context to offer it holds it, until a test names its spec. Then the session
  shows in the context whose folder holds that spec, by the rule a failure follows
  ([Failures placed by one context](#failures-placed-by-one-context)): it stays when its folder holds it or no other
  folder of a context reading the run does, else it ends in the folder it leaves and shows in the one that holds it.
- **Bounded**: at most `MAX_CI_RUNS` (2) runs of one instance, project and branch, the newest; a newer run takes the
  oldest's place, which ends. A session lists at most `MAX_CI_TESTS` tests (the running ones, then the latest that
  ended, a failure before a pass), and the service keeps at most 1,000 tests of a run. It is pushed at most every
  500 ms, only when it differs from the last one sent.
- **Read** from the run's stream, shared with the context's run in progress: `test-begin` and `test-completed` (a
  time-out as `timedOut` live and `timedout` from the catch-up), `live-view` (`watchable`: the project's live view is
  on and the run holds a key), `live-worker` (a worker's test held at its failure for the project's controllers,
  `readCiHold` of `@piwitests/run-model/ci`), and its tally from `init`, `run-progress` and the instance's `run-progress`. Opening
  the stream needs what opening the run needs (`project:read`, a run that is not another person's private one).
- **Positions** come from the steps the run's reporter streams while someone has the run's stream open, the service
  among them (`step-begin`, `step-end`): each worker's innermost open step, a fixture's left out. A step names its file
  as the CI machine does; the service learns where the run's Playwright config sits there from a step in the running
  test's own spec (`ciBaseOf`), and places a file under it in the context's folder (`workspaceFile`), never one in
  `node_modules`, above the folder or missing. The line is the run's commit's.
- **Watch**: a running test of a `watchable` run can be watched in the client's worker panel, read-only
  ([Watching a CI lane](#watching-a-ci-lane)), and carries its lane's view on the run's page (`watch`,
  `?watch=<shard>.<lane>`), which the clients offer beside it.
- **Held**: a running test whose lane's worker holds it at its failure (`ciHoldOf`: by its lane, else its worker)
  carries `held`, in the run page's words (`ciHoldWords`: `Failed, held at its line`, `Held for Ana · until 12:05` in
  the person's clock, the error, its place, `The CI job’s own timeout still runs.`), and `letGo` while the client's
  watch shows its lane as a controller's (`watching`, `offersLetGo`); the session is pushed again as the watch changes
  (`watchChanged`). A hold is its own worker's test's alone, and its `id` (`ciHoldKey`) and the button's words
  (`letGoLabel`, `letGoTitle`) come with it, so neither client writes them. The holds heard go at each `init`: a stream
  opened again names only the workers connected now, never one that left meanwhile.
- **Paused**: each connected worker's latest `live-worker` event (`states`, forgotten at each `init`, a test's only from
  its own worker: `ciWorkerStateOf`) gives its running test `paused` (`readCiPause`, `ciPauseWords`: `Paused by Ana ·
  until 12:05`, the call, its place, the job's timeout), `pauseAsk` (`ciPauseAskWords`: `Pause asked by Ana`, or why a
  Pause was dropped), and, while the client's watch shows its lane as a controller's, `controls`: what
  `ciControlsOffered` decides, each with its label and title in the run page's words, and the state they follow
  (`ciControlStateKey`: the worker, its test and the instance's `pauseSeq`, so a state that comes back reads as
  another), which a client asks one of once.
- **Ends** with its run (`run-finished` with a final status, or the instance's `run-finished`, `run-submitted`,
  `run-cancelled`), when its context reads another instance, key, project or branch, or when a newer run takes its
  place: the last notification says `ended`, and the run's stream is let go.

### Watching a CI lane

`piwi/ciWatch { root?, runId, shard, lane, on, layers?, text? }` (`src/ci-watch.ts`, one `CiWatch` per service) shows
the lane of a running test of a CI session in the client's worker panel, read-only, through the instance's watch of the
run, opened with the editor's key (`PiwiClient.liveWatch`, `project:read`; the key counts as its owner in the
instance's bound of watches per person).

- **Opens** on the lane's worker in full: `worker` (the lane's running test's Playwright worker index, else its latest
  test's: `CiSessions.watchTarget`), `slot` (`lane - 1`), `shard`, and `CI_WATCH_SIZE` (960 by 600 device pixels), so
  the instance follows the lane through its next tests and the worker Playwright starts in it. Refused, before asking
  the instance, for a run no session follows, one that is not `watchable`, and a lane no test ran in yet; then with the
  instance's own words (a project with the live view off, a worker not in it, a run no longer live, too many watches),
  and for an answer that is not `application/vnd.piwi.live-stream` (an older instance: the clients offer the
  dashboard). The answer comes once the instance opened the stream; an instance that has not within 15 s
  (`OPEN_MS`, under the 20 s the JetBrains plugin waits) is refused, its request let go. A client that gives up on
  an unanswered `on: true` sends `on: false`.
- **One at a time.** Another lane of the same run, instance and key is shown on the open watch by a POST naming it
  (`PiwiClient.changeLiveWatch`: `watch`, `focus`, the size); any other lane is a new watch in its place. A refused
  change ends the watch.
- **Reads** the stream with core's `createLiveMessageReader` and `readLiveViewerMessage`: each `frame` of the lane goes
  to the client as `piwi/ciFrame` (the JPEG in base64, the test's title, the call's title), one at a time, the newest
  alone waiting (`FrameSender`); a `refused` as `refused`; a test's outcome goes nowhere. A frame is masked by the
  worker before it leaves the CI machine, and the service keeps none.
- **Layers.** The layers the client asks (`layers`: `calls`, `events`, `text`, `filmstrip`) are the watch's `layers`
  (its query, then the POST's; the call log is the full view's own `call-log`), each `call-log`, `page-event`, `text`
  and `thumb` of the lane going to the client as `piwi/ciLayer` as it comes, with the worker that sent it (a retry runs
  in another), those it asked for alone. The same lane
  asked again with other layers changes them on the open watch, and `text: true`, or the layers listing `text` anew,
  has the POST ask the worker for its page's text (`text: true`); an ask while the last one waits for its answer, or
  within `1000 / LANE_TEXTS_PER_SECOND` ms of it, is that one, and the instance hears none. A refusal of either leaves
  the watch as it was.
- **Ends** as the client asks (`on: false`, or another lane: no word), and otherwise with `ended` saying why: the
  instance ends the watch or the lane's view (`end`), its session ends (`sessionChanged`: the run ended, or the service
  follows it no more), the stream closes or breaks, or it brings nothing, heartbeat included, for 45 s.
- **Counts** on the instance as a full view of the lane, a controller's when the key's owner may control the project's
  runs (`run:control`), which its `hello` says (`controller`): a test that fails in the lane then waits for its
  controllers when the project holds failing CI tests.
- **Let it go** (`piwi/ciLetGo { root?, runId, shard, lane }`, `CiWatch.letGo`) goes on this watch alone
  (`PiwiClient.letGo`, `POST …/live-view/let-go` with the watch's id and the held worker, `CiSessions.heldWorker`), and
  only once its `hello` said it counts as a controller's: refused before asking the instance for another lane, a watch
  of someone who may not control the run, or a lane that holds nothing; then in the instance's own words.
- **Pause, Resume, End the test** (`piwi/ciControl { root?, runId, shard, lane, command }`, `CiWatch.control`) go on
  this watch the same way (`PiwiClient.liveControl`, `POST …/live-view/control` with the watch's id, the lane's worker,
  `CiSessions.laneWorker`, and the command): refused before asking the instance for another lane, a watch of someone
  who may not control the run, or a lane naming no worker; then in the instance's own words.

Checked by `tests/ci-watch.test.ts`, against a stub instance that serves the live stream and takes the POSTs, and
`tests/ci-sessions.test.ts`.

### The editor's own run

`piwi/runArgs` and `piwi/runSelection` give each command a ref: `ed-` and 8 hexadecimal characters. The ref goes in the
command's environment, as `PIWI_ORIGIN_REF` beside `PIWI_ORIGIN=editor`, and in `RunCommand.ref`. The Flake Lab lines
and the fix plan's verification carry `PIWI_ORIGIN=editor` alone, with `RunCommandArgs.follow`: the client asks
`piwi/followCommand` for them, which gives them a ref and the run channel, and runs the answer as it runs a test run,
its end told (`piwi/commandEnded`) and Stop ending it; a plain terminal command when the answer is null. The ref goes
in `PIWI_RUN_REF`, which names the run on the run channel alone: a command of several runs (a Flake Lab line's batches)
is not the editor's own run on the instance. The service follows only the commands it gives so (`followableCommand`: a
fix plan's verification as `verificationCommand` builds it, a Flake Lab line).

A repeated run and a followed command are runs nobody attends (`unattended`, its own `MAX_RUN_COMMANDS` latest): their
workers keep a run connection, so they are listed, paused and stopped as the others, but they hold no failure
(`holdsFailures`, the session's `hold` absent), turn headed for no `page.pause()`, take none of the editor's breakpoints
(`setBreakpoints`), and let a stop no one asked for go on at once (`UNASKED_STOPS`: a breakpoint, a `page.pause()`),
said once per run; a Pause, a Step or a Run to someone asked for waits.

`piwi/runArgs` runs tests either way:

- by id: the instance resolves the ids to tests (`selections/preview`), and the service writes each test's spec and
  line itself, from its whole path (`ownTestFilters`, `locationArg`), each spec whole when the lines would pass 8,000
  characters, a spec the checkout does not hold left out. Without a spec it holds, it runs by the instance's own
  arguments, relative paths that also take a spec whose path ends as theirs. `piwi/runSelection` takes a saved
  selection's tests the same way, else its stored command;
- by location (`RunTestsArgs.locations`): a spec under the context's folder and the line of its `test(…)` call
  (`isTestLocation`, `specLocation`). This needs no instance, so it runs a test just recorded.
- to debug a failure (`RunTestsArgs.debug`): the test of a spec its title names, headed with one worker, stopping once
  at the failing line ([A run that debugs a failure](#a-run-that-debugs-a-failure)).

With `repeat`, it runs each test that many times without retries (`repeatArgs`: `--repeat-each=3 --retries=0`, for
**Verify ×3**), headless: neither the breakpoints nor the record channel are passed, and the run channel only for a
run nobody attends. A repeated command's
run counts the `test-completed` results of its stream, once per execution (`RunWatch.tally`), beside the run's own
counts, which hold one result per attempt, project and repetition (an older instance kept one per attempt and
project). Its `piwi/runEnded` carries `repeat` (`repeatVerdict`): `Passed 3 of 3`, `Failed 1 of 3`, or
`Failed at least 1 of 3` when the stream missed some results. When its run reached no instance, its
`piwi/commandEnded` brings a `piwi/notice` from the exit code (`exitVerdict`).

The service looks for the run carrying the ref in two ways:

- it asks the instance (`latest-run?origin=editor&ref=`) for two minutes: every 2 s while the instance's stream is down,
  every 20 s while it is connected (its `run-started` names the run), and once when the stream connects;
- it reads each `run-started` the stream announces, and takes the run whose metadata names the ref.

It keeps the run found in `PiwiContext.ownRuns` for its lifetime: its failures read `your run #N` and are
`source: 'own'` in `piwi/failures`.

A run the developer started in a terminal or in the IDE's test runner (`RunSession.terminal`, `RunSession.runner`) is
the developer's own too, once its own process names its page on the context's instance (`RunSession.page`): the run
watch adopts it under its run channel's ref (`RunWatch.adopt`, from the sessions' `notify`): it asks the instance for
the run once, takes it only from the context's instance (by origin and path) and project, follows it, and tells its
verdict as it ends with its origin (`RefWatch.origin`), a run that ended during that read with the failures read before
it ended. A run nobody attends (`isUnattendedRef`) is not adopted.

A client says when the command ended (`piwi/commandEnded`, with its exit code). The service then reads the run once
more, and when no run carries the ref 5 s later, it sends `piwi/notice`. The instance is not asked for the ref again.
A later run carrying the ref, a rerun of the command (the Run tool window's Rerun, VS Code's **Tasks: Rerun Last
Task**), is the editor's own once the instance's stream announces it, whatever was found before. The service keeps the
refs of the 50 latest commands.

A command sent to a terminal whose environment holds another ref (`piwi/commandStarted` with `terminalRef`) is not
looked for by its own ref: its run carries the terminal's ref.

## Breakpoints and picked locators

### Breakpoints

`piwi/runArgs` and `piwi/runSelection` take the editor's enabled line breakpoints (`breakpoints`, 0-based lines). For
those in files under the context's folder:

- they go in the command's environment as `PIWI_PAUSE_AT`: `tests/login.spec.ts:42;tests/pages/checkout.page.ts:9`,
  relative to that folder, 1-based, separated by semicolons (`pauseAtValue` in `src/analysis.ts`);
- the run is started to be watched (its Hold failures on), and stays headless: a stop at a breakpoint is watched in
  the worker view as any headless stop is. It goes headed (`headedCommand`) only for a reporter that stops at none
  headless, older than `HEADLESS_PAUSE_REPORTER_VERSION` (0.62.0) or of a version unknown, or for a run with no run
  channel, the record channel having failed to listen (`breakpointRunHeaded`).

The person's start options (`RunStartOptions`, the clients' settings, sent with every test run the editor starts) go
over that: `headed` appends `--headed` unless the command carries `--headed`, `--ui` or `--debug` (`headedCommand`;
a repeated run takes it too), the only way a test run the editor starts runs headed but for a `page.pause()` and a
debug run, and `holdFailures` turns the run's Hold failures on
or off from its start for a run with a run channel that holds failures (`withStartOptions`). A debug run, and a
command the service names (`piwi.runCommand`: a Flake Lab line, a fix plan's verification), take none.

The client adds its Send to editor address as `PIWI_EDITOR_SEND` to a command that carries `PIWI_PAUSE_AT` or
`PIWI_RUN_CHANNEL`, or whose `RunCommand.pauses` is set. The reporter's capture fixtures pause the run, with Piwi's
pause bar, before a call that Playwright's debugger stops at on those lines (a navigation, an action, a read, an
assertion). A locator picked there is posted to that address with its file and line. Breakpoints changed while the run
goes on reach its workers through `piwi/setRunBreakpoints`
([Controls, breakpoints and the paused page](#controls-breakpoints-and-the-paused-page)).

Each refresh reads the version of `@piwitests/reporter` the context's folder installs (`reporterVersion` in
`src/workspace.ts`): in its `node_modules`, else in that of a folder above it, up to the repository root.
`piwi/runStatus` carries it as `reporterVersion`. With breakpoints and a reporter older than `PAUSE_REPORTER_VERSION`
(0.48.0), `RunCommand.notice` says so; the client shows it once as a warning, and the run starts anyway. A missing
reporter says nothing.

### Picked locators

`piwi/applyPick` answers the edit that puts a picked locator in place of the locator chain its line holds now
(`pickEditOnLine`: the chain `replaceLocatorOnLine` replaces). The file is the one at `uri`, else the one at `file`, a
path relative to a Playwright config's folder (never absolute, never through `..`), open or saved. The line is the
run's: while a worker of a run is stopped on it, it is mapped through the edits since that run started
(`stopLineNow`, `RunLines`), as a recording's hand-off at a stop is, so a pick lands on the paused call after a recording
wrote above it. The edit is null when the line holds no locator chain, or was removed or cannot be followed, and the
client then inserts the locator at the cursor.

## Run control

The runs the service builds are followed and steered from the editor and from Piwi Picker, with no debug session. Each
worker of a run tells the service over the run channel what it runs and where it stopped. The service tells the client
(`piwi/runSessionChanged`) and Piwi Picker (the hub), and passes their controls on to the worker.

### Run sessions

`src/run-sessions.ts` (`RunSessions`) keeps one session per run, by the ref of its command (`PIWI_ORIGIN_REF`).
A run the service built opens its session as the client says its command started (`piwi/commandStarted`,
`RunSessions.commandStarted`), `starting` until its own process or a worker connects (`STARTING_MS` at most), so the
clients and an agent's `run_list` list it and stop it while a web server or a global setup runs first; the run line
says `starting <name>…`. It ends as its command does, whatever connected. A command whose terminal carries another ref
is listed once it connects. Each run the service registers on the run channel is named after what it runs (`runName` in
`src/commands.ts`: its first filter and how many more, the title it greps, else every test, then `×N` for its repeats;
a command of another kind by its words, `commandName`), as `RunCommand.name` and `RunSession.name`, which the clients
use for its task or Run tab and wherever they name it, kept while the run lives.

A run started in a terminal attaches the same way, its reporter having read the run channel from the discovery file
([The discovery file](#the-discovery-file)), under a ref of its own (`terminal-<pid>-<time>`, `TERMINAL_REF_PREFIX`)
that no command of the service's names (`terminal` in `RunSessionsOptions`; the server's test is the prefix and a ref
it never built). Its session says so (`RunSession.terminal`, the hub's `HubSession.terminal`), so the clients show it
as one and offer no Stop, the terminal's to give. A run an editor's own test runner started (a JetBrains IDE's
Playwright run configuration) is one too, its process's `run-begin` or a worker's `run-attach` saying so (`runner`,
kept as `RunSession.runner` and `HubSession.runner`): the clients name the runner in place of the terminal. It starts
with the editor's breakpoints as the client last sent them (`piwi/setBreakpoints`, kept as `setEditorBreakpoints`), as
lines of its code: the files as they stand when its first connection opens. Its Hold failures is off from its start:
a failure stops a worker of it and goes on at once, until a person or an agent turns it on.
It ends 5 s after its last worker and its process left, having no command.

A job the desktop app runs in a throwaway checkout of a commit of a folder this workspace holds (a reproduction, a
bisect step, a Flake Lab) attaches too, the app's shell having given it this service's run channel, under a ref that
names the commit (`desktop-<id>-at-<commit>`, `checkoutCommitOf` in `@piwitests/core/run-channel`). Its folder is no
context's (`root` null), so its stops are at the checkout's files; its session says so (`RunSession.checkout`), and the
clients name the reproduction and its commit where it stops and offer no Stop, the app's to give (`canStopRun`). A
reproduction holds its failures from its start (`watched`); a bisect step or a Flake Lab, a run nobody attends, none.
The code made at its stops is offered to copy ([Code from a stop](#code-from-a-stop)), and Record is refused there.

Each worker of a run keeps a connection to the record channel's socket for its whole life (`run-attach`,
`@piwitests/core/run-channel`), opened with the channel's token, compared in constant time (`sameToken`). The session
files it by Playwright's worker index, with:

- the test it runs;
- its state: `running` a test, `stopped` before one of its calls, or `between` tests;
- where it stands stopped (`RunStop`);
- whether a Pause reached it and it has not stopped yet (`pausing`).

Those four are its lane's (`parallelIndex`), which the session keeps as it stands through core's reducer
(`@piwitests/core/live-lane`, `RunSessions.hear`): what a worker says (`run-attach`, `test-begin`, a Pause, `waiting`,
`stopped`, `running`, `test-end`, its connection closing) and the run's `run-end` are lane events, and a worker reads
its lane only while it is the lane's worker. The worker Playwright starts in the lane again takes it between tests; a
Pause sent between two tests waits for the next one. A run that starts under the ref while the session of the one
before lingers (its process connecting, or a worker before it) starts its lanes from nothing heard. The clients receive
the state ready and work none of it out.

A connection naming the index of a worker connected now is closed: another process the run's environment reached (a
test running Playwright itself) takes no worker's place.

The run's own process (the reporter in Playwright's runner) keeps a connection of its own from its `onBegin` to its
`onEnd` (`run-begin`, `RunSessions.attachMain`): how many tests the run holds, then each that ended for good
(`run-progress`, with how many of the skipped were ended at a stop, `endedAtStop`) and how the run ended with its
first failure (`run-end`), which the session keeps as `RunSession.progress` (`HubSession.progress`): the status bars
count from it. Its page on the instance (`run-page`, its
number and address, once the reporter knows them) is kept as `RunSession.page` (`HubSession.page`), which every surface
links as `#78 · Open`; the hub names each stop's line where it stands now in the editor (`lineNow`, through
`RunLines`), and a run whose reporter connected is remembered (`heardFrom`) so a command that ends without reaching the
instance says which of the two went wrong. While it is connected the run goes on
between its workers, and once it closed with no worker left the run ends after the same 5 s. One such connection is
taken per run; a reporter that predates it opens none, and its run has no progress.

`piwi/runSessionChanged` carries the whole session, and only when it differs from the last one sent:

- at once when a worker stops, goes on or leaves, or a Pause reaches it, in a burst at most every 50 ms
  (`SESSION_BURST_MS`);
- at most every 300 ms (`SESSION_PACE_MS`) when a worker connects, or starts or ends a test.

The run ends with its command (`piwi/commandEnded`, which closes the connections of its workers still closing), or 5 s
after its last worker and its own process left with none connecting (`SESSION_LINGER_MS`). A run that ends before its
process said how (`run-end`), or whose process left without saying it, ends `interrupted`. Its last notification
carries `ended`, and a later worker of the same ref (a rerun) starts a new session.

Each stop is named by the time it happened (`RunStop.since`, ISO 8601). `stamp` makes each stop's `since` later than
the run's stop before it, so it names that stop alone.

### Controls, breakpoints and the paused page

`piwi/runControl` answers every control with what was asked, or why nothing was (`The test is running.`,
`2 workers are stopped: choose one.`, a test's `cannotPause`):

- `pause` goes to the workers that run a test or are between tests. Each stops at its next call, or at the next test's
  first.
- `step`, `resume`, `finish`, `run-to` and `end` go to the one stopped worker, naming its stop, which a worker past it
  ignores. With `since` (the stop the client showed), they go only to the worker stopped there, else the answer is
  `The test went on.`
- `end` (End the test) is refused for a worker whose `run-attach` does not take it. Its worker ends the test there,
  skipped, or, at a failure or once the test function ended, lets it end as it is; the answer says which
  (`Ending the test: it is reported as skipped.`, `The test failed already: it ends as it failed.`). The stop's
  `intents` list `end` but at a failure, for every viewer (`stopIntentsOf`).
- `give-up` (End the test while a Pause waits) goes to the pausing worker whose test waits in a call, which a worker
  that lists `give-up` in its `features` says (`waiting`, said again as the call changes, with a null title once it
  waits in none; kept as `RunWorker.waiting` until then or until the test stops, goes on or ends, `intentsOf` offering
  `give-up` meanwhile). It names no stop but the test (`testId`), which a worker running another test refuses, and
  drops the Pause: a locator call that carries the end signal is given up at once, and after any other call the worker
  skips the test at its next locator call; the answer says which (`Ending the test: <call> is given up.`, `Ending the
  test as <call> returns.`).
- `front` (Show the browser, `piwi/stopAction` and the hub's `front`) asks the worker stopped at `since` to bring its
  page's window to the front (`RunSessions.front`), for a worker that lists `front` in its `features`
  (`RunWorker.showsWindow`) at a stop its pause bar shows; the stop's `intents` list it there alone. It answers no stop
  and takes no driving: the test stays where it stands.

A worker's stop ends with its `running`, whoever ended it: the pause bar, the editor, or the test ending under it or
closing its page, which the worker sends unanswered. A control naming that stop afterwards is refused the same way.

`piwi/setRunBreakpoints` replaces the run's breakpoints in each of its workers, and in each one that connects later.
The service keeps the breakpoints of the 50 latest runs. `piwi/setBreakpoints { places }` is the editor's breakpoints as
they stand, sent as the service starts and as they change (only when they differ): a run started in a terminal starts
with them.

`piwi/pausedPage` asks a stopped worker for a JPEG of its page. The answer is null after 10 s (`PAUSED_PAGE_WAIT_MS`),
when the worker leaves, or when it is not stopped. From a reporter that names it, the image carries the page's viewport
in CSS pixels (`width`, `height`).

`piwi/pageView { ref, worker, since, on }` opts the editor's paused-page panel into that stop's live frames
(`piwi/pageFrame`). `ClientPageView` is its `Viewer`, sharing `RunSessions.watch` with the hub. It sends one notification
at a time and keeps only the newest waiting frame, discarding it when its stop ends or the panel leaves. Input
(`piwi/pageInput`) is validated and limited to 200 events a second, and only reaches the exact watched stop. A release
request or ending the watch releases held buttons and keys. Both clients keep input off until Interact is chosen;
hiding, closing or resuming ends their watch. A reporter without `view` keeps the still-image preview.

`piwi/laneView { ref, lane, on }` opts the editor's worker panel into a lane's frames (`piwi/laneFrame`, each naming
its worker, its test and, at a stop, the stop's `since`), running or stopped. `piwi/lanePin { ref, lane, page }` pins
one of the lane's pages for the lane the panel watches (`ClientLaneView.pin`), refused for a lane it does not watch or a
page the worker no longer lists (`RunSessions.lanePages`), and with no `page` follows the test again; `piwi/laneView`
keeps the pin (`lanePinOf`). The pinned page's frames carry `page` and `pinned`. `RunWorker.pages` names each page for
the panel's row (`RunLanePage.name`, `size`, from `@piwitests/run-model/pages`), and `RunWorker.pinned` says which one
the editor's view pins. `ClientLaneView` is its `Viewer`,
sharing `RunSessions.watchLane` with the hub: one lane at a time, its frames sent one at a time, the newest alone
waiting, none once `laneFrameGoes` says it no longer goes, and its watch ended with the run (`watchesLane`). At a stop
of the lane's running test, `piwi/pageInput` naming that stop goes to the lane's viewer when the page view does not
watch it; leaving lets go of what its input held there. `RunWorker.watchable` says which workers it takes.
`piwi/laneStream` gives the client the lane stream's address on the hub and a new token (`LaneStream.grant`, closing
the stream open), or none while the hub does not listen. The hub serves `GET /api/lane-stream` (`LANE_STREAM_PATH`)
behind its `Host` check, to a request with no `Origin` and the token as a bearer
(`sameToken`), one stream at a time. While it is open, the panel's frames go there as the Runs window's do (a run record
per image, a JSON line for a refused one, a blank line every 15 seconds: `laneStreamChunk`), else, or once a write
fails, on `piwi/laneFrame` in base64 (`laneFrameMessage`); a frame left unread `drainMs` (5 seconds) closes the stream.
Its `layers` (`calls`, `events`, `text`, `filmstrip`) are the viewer's layers of the lane (`LaneParams.layers`), each
`lane-layer` of them going to the client as `piwi/laneLayer` as it comes, none of a lane it stopped watching
(`ClientLaneView.layer`). The lane it watches, asked again with other layers, changes them in place, the lane view
kept on; `text: true`, and the layers listing `text` anew, ask the lane's worker for its page's text now
(`RunSessions.laneText`, the run channel's `text` request), refused unless the viewer shows the text. An ask while the
worker's last one waits for its answer, or within `1000 / LANE_TEXTS_PER_SECOND` ms of it, is that one, answered as it
was: the worker hears no request of it. `layers` that list `text` anew count as an ask, which the worker takes as it
hears them, so a change of the layers with `text: true` takes the text once. `RunWorker.layers` says which workers
send them.

**The running line.** For a client that says it marks it (`InitializationOptions.runningLine`), `RunningLines`
(`src/running-lines.ts`) keeps the call each lane's running test is in and tells it as `piwi/runningLine`
(`RunningLine`: the run, the lane, the worker, and `call` with the test's id, the call's title and its place as a file
URI and the 0-based line of the run's code, as a stop's, which the client maps through the edits since the run
started), as the credentials' `runningLines` chooses: `all` (the default), `watched` or `off`. The lane the client
watches takes it from its call log: the lane view asks `calls` beside the layers the client names. Every other lane
takes it from its worker's `position` messages, which `RunSessions` asks a worker whose `run-attach` lists `positions`
for (`{ type: 'positions', on }`) while the choice is `all`, a desktop app's checkout left out; a lane whose watch ends
keeps its line only while its worker sends positions. A line goes (`call: null`) as the test ends or stops (a stop has
a mark of its own), as the worker leaves or the run ends (`changed`, on every session change), and as the choice stops
marking it (`switched`); a call that names no place in the user's code leaves it where the last placed call was; a call log or a position of a test the
lane no longer runs, or of one stopped, changes nothing (`RunSessions.laneRunning`). Only a change is told, the lines
that changed going together at most every 250 ms (`RUNNING_LINES_PACE_MS`). The call log reaches the client as
`piwi/laneLayer` only when its layers name it. A client without the option hears none, and a service that predates
it sends none: the client then marks nothing. The page's own lines (its console errors, errors nothing caught, failed and slow requests) are the
`events` layer of the same lane.

`piwi/pickAt { ref, worker?, since, x, y }` (`RunSessions.pickAt`, the hub's `pick-at` too) has the stopped worker pick
the element under a point of its page, in those CSS pixels (a point of the image is `x * width / naturalWidth`,
whatever the device scale factor), and send its locator where a pick goes. It answers `{ ok, message, locator }`, and
is refused without `since`, for a point outside 0 to 10,000 and for a reporter that does not take `pick-at`.

**Places.** A place a client sends (`run-to`, the breakpoints) is a line of the run's code: the client maps a line of a
document edited since the run started back to it. A worker names a place relative to the run's working directory
(`run-attach`'s `cwd`, the config's folder as the file system spells it). The session:

- gives the client the file's URI under the folder as the workspace spells it;
- takes the client's lines (URIs, 0-based) relative to either spelling;
- refuses a file outside the run's folder (`run-to`) or leaves it out (the breakpoints), as `PIWI_PAUSE_AT` leaves it
  out.

### Stops no pause bar shows

A stop in a headless run shows no pause bar (`RunStop.bar` is false), so only a surface outside the test's page can
answer it:

- a client that says so in its initialization options (`InitializationOptions.runControl`, as both clients do);
- a hub connection that subscribed ([The hub](#the-hub)).

`answersStops` in `src/server.ts` tells whether one of them is there. Without one, such a stop is resumed as soon as it
is heard, with a `piwi/notice` once per run. While a subscribed hub connection hears the runs, the stop waits even
when the client lacks `runControl`; when the last one goes, the stop goes on (`RunSessions.surfacesChanged`).

**A held failure.** A worker's stop with the reason `failure` (a test failed while its run connection was open, its page
held once the test ended) names the failing error's first lines (`RunStop.error`, in `piwi/runSessionChanged` and the
hub's `session`), which a reporter that predates it leaves out. Every run the service builds has a run channel and both
clients answer stops, so a plain Run would hold every failure. One no pause bar shows therefore waits only while its
run's **Hold failures** is on (`RunHoldFailures`, `RunSession.hold` and the hub's `HubSession.hold`, with who set it):

- on from its start in a run started to be watched (`watched`: the service built it with the editor's breakpoints or
  for a `page.pause()`, headed, or the person's start options ask it), `by: 'start'`, off from its start
  otherwise;
- as a person turns it on or off (`piwi/holdRun`, the hub's `hold`: an editor, Piwi Picker, the desktop app's window),
  `by: 'person'`, or an agent does (`run_follow`'s `hold`), `by: 'agent'`, kept by ref (`RunSessions.hold`, the latest
  `MAX_KEPT_RUNS`), a run whose first worker has not connected yet included.

The hub's `follow` (a Runs window open) holds nothing. Otherwise a failure goes on at once, with no notice (no client
hears of it); one held goes on when its run's Hold failures is turned off, and when no surface that answers stops is
left (`RunSessions.surfacesChanged`). A worker holds a failure only for a service that says it shows one: its `run-attach`
lists `holds`, answered with `attached` (`SHOWN_HOLDS`): a failure's only while its run's Hold failures is on, and
again each time it turns over (`tellHolds`), so a worker whose run holds none does not stop at a failure. A service that
predates it says nothing, and the worker holds none.

A worker's `notice` (a control its reporter does not take) is a `piwi/notice` too.

The service stopping closes every worker's connection: a stop no pause bar shows then goes on, and a stop the bar
shows waits there for its answer.

### The hub

Piwi Picker follows and steers the same runs through the hub's WebSocket (`src/run-hub.ts`, `RunHub`, framed by
`@piwitests/core/run-hub`). The service opens it beside the record channel once initialized, on `127.0.0.1` alone, on a
free port: `ws://127.0.0.1:<port>/piwi/hub` (`HUB_PATH`).

**The handshake.**

- Any other path is a 404, and a plain HTTP request a 426, but for the Runs window's page and its routes, which the
  editor's hub serves on the same port ([The Runs window's page](#the-runs-windows-page)).
- A handshake whose `Host` is not `127.0.0.1` or `localhost` at its port, or at one the client forwards to it from the
  browser's machine (`piwi/hub` with `forwarded`, a remote window's; 8 at most, `forwardedPorts`), is refused with a
  403 before any WebSocket opens (`hubHostPort`: a page reached under another name, DNS rebinding). So is one whose
  `Origin` is not a browser extension's (`isExtensionOrigin`: `chrome-extension://` and 32 letters `a` to `p`,
  `moz-extension://` and a UUID; never `http(s)`, `null` or `file`). One with no `Origin` opens: a browser always sends
  one, so it is a process of this machine (the desktop app's server, which observes the editors' runs), and its
  `hello` needs the token as an extension's does. `piwi/hub` answers the hub's address and the forwarded ports it
  takes, once it takes them, so a client lists a forwarded address only after. A connection whose `Host` names a
  forwarded port, even one of the hub's own number, is the browser's machine's: it opens no trace on this one.
- Past 16 open connections, or 8 open that did not say hello, a handshake gets a 503.
- A handshake's headers must arrive within 5 s and fit in 8 KiB.

**Hello.** The first message must be `{ type: 'hello', token }` with the hub's token within 5 s (`HUB_HELLO_MS`), else
the connection closes (4001, 4002). The token is random per start, compared in constant time (`sameToken` in
`recorder/handoff.ts`). The hub answers `welcome`: its pid, version, client, the workspace's first 64 folders,
`keepaliveMs`, and what it does beyond every hub (`features`: `peers`, `lanes`, `hold`, `presence`, `layers`, `pages`,
`pace`, `attempts`, `stop`
where its host can stop a run, `RunHubOptions.stopRun`, and `trace` where its run sessions start the trace viewer on
a machine that shows its window, `RunSessions.opensTraces`, for a connection not through a forwarded port, and
`share-window` where its host is an editor window, `RunHubOptions.sharesWindow`, and `runs-window` where it serves
the Runs window's page, `RunHubOptions.servesRunsWindow`; `hubFeatures`). A reader keeps the
features it knows; a hub that predates the list reads as having none.

**Who holds the token.** The token is in the discovery file ([The discovery file](#the-discovery-file)), which only
this user reads. The editor's Send to editor endpoint lists it to whoever holds the pairing's token, which the runs the
editor starts hold too (`PIWI_EDITOR_SEND`). The hub keeps other users and web pages out; this user's own processes are
not a boundary.

**Commands.** Every later message is a command with an `id`, checked field by field (`parseHubCommand`):

- `subscribe`;
- `follow` (`on`): a person follows the runs there, a Runs window open, named in each run's presence; it holds nothing;
- `drive` (`since`, `on`): the connection drives the stop, or gives it back ([Presence and one driver](#presence-and-one-driver));
- `hold` (`ref`, `on`): the run's Hold failures, as a person sets it, the hub's feature `hold`
  ([Stops no pause bar shows](#stops-no-pause-bar-shows));
- `stop` (`ref`): the whole run ends as the tool that started it ends it, the hub's feature `stop`: the editor asks
  its client (`piwi/stopRun`, a client that said `stopsRuns`), the desktop app's server its window
  ([Another host](#another-host)); a run that ended, or one started in a terminal (`canStopRun`), is refused;
- `runControl`: `pause`, and `step`, `resume` and `finish` with the `since` they need, as `piwi/runControl` takes them
  (Run to a line stays in the editor);
- `pausedPage`;
- the intents `pick`, `record`, `assert` and `assert-region` (`RunSessions.intent`), with `since` too;
- `requests` and `mock` (`request`, a kept response's id), with `since` too;
- `view` (`on`), `input` (`events`) and `pick-at` (`x`, `y`), with `since` too ([The live view](#the-live-view));
- `watch` (`lane`, `on`, `layers`): a lane while its tests run, with no stop, and the layers it takes beside its frames
  ([The live view](#the-live-view));
- `openTrace` (`ref`, `lane`): the lane's running test's trace so far in Playwright's trace viewer, on this machine,
  the hub's feature `trace` ([The trace so far](#the-trace-so-far));
- `share` (`ref`, `on`): the run shared live on the team instance, or no more; with `scope: 'window'`, at a hub whose
  features list `share-window`, each run of the editor window until the person stops (`piwi/shareRun`'s window scope,
  the `ref` optional), refused elsewhere with a sentence. Each subscribed connection hears the window's state after
  the runs `subscribe` answers with, then as it changes from any surface (`{ type: 'share-window', on }`,
  `RunHub.shareWindowChanged`).

The intents, `requests` and `mock` go through the same `StopActions` as the client's `piwi/stopAction`
([Code from a stop](#code-from-a-stop)); the code goes to the client alone.

Each command is answered once (`{ type: 'answer', id, ok, message }`, with `image` too for `pausedPage`, `requests`
for `requests` and `locator` for `pick-at`, the sentence cut at `MAX_HUB_MESSAGE` with the cut marked). An answer whose
sentence is one of `ANSWER_SENTENCES` (`src/run-sessions.ts`, which says them from that table) carries its `code`
(`HUB_ANSWER_CODES` in `@piwitests/core/run-hub`), and `share` once done `share-on` or `share-off`, so Piwi Picker says
it in its own language. A command of
another type, with a field it cannot take, or answering a stop without naming it
(`The command needs the stop it answers.`) is answered `ok: false` with why. A connection has at most 16 commands
waiting. A message that is no command (not JSON, no `id`) closes the connection (4003), as do a binary frame (1003) and
a frame over 64 KiB (`MAX_HUB_FRAME`, 1009). Nothing a command asks evaluates code or reaches an instance, and no
command names a file: `openTrace` starts the project's own Playwright on the one file the lane's worker names, once it
passed the checks.

**Intents.** An intent is asked of the one stopped worker (or the one named), at the stop `since` names. It is refused
at a stop no pause bar shows (`bar: false`) unless the connection watches that stop's live view, which drives it
there (`IntentParams.viewer`, `StopActions.action`'s `viewer`), and for a reporter whose `run-attach` does not list it
in `takes`.
Otherwise it goes to the worker as a `request` naming the stop, and the worker's answer is passed on (10 s at most).
The worker refuses one at a stop that is ending, or whose page it cannot tell; such a stop has no image either.

**Subscribe.** `subscribe` answers, then sends each live run as the client last heard it (`RunSessions.current`: the
view last sent, a run the client heard nothing of yet left out), and from then on every `piwi/runSessionChanged` the
client hears, so both show the same. With `recent` (Piwi Picker's), the live runs are followed by the runs that ended
in the last minute (`HUB_RECENT_MS`), as each was sent last, oldest first, five at most and none of a ref that runs
again, so a connection that came up just after a run ended hears how it ended. Each run goes as a `session` with:

- the run's command line, kept by ref for the 50 latest commands the service built, cut at `MAX_HUB_COMMAND` with the
  cut marked;
- its folder's label and its Piwi project;
- each worker's `intents` (`RunSessions.intentsOf`): Assert, Assert a region and Mock a request only while the
  client writes the code from a stop;
- each stop's `intents`, what it takes from that connection now (`RunSessions.stopIntentsOf`): `input` only while it
  watches the stop's live view; Pick, Record, Assert and Assert a region where the bar shows or while it watches.

What the hub sends fits what `parseHubMessage` reads.

**Attempts.** Each `session` names when its run began (`started`, ms since the epoch: `RunSessions.startedOf`, its
session's opening). A subscribed connection hears each attempt of a run's tests as it begins and as it ends
(`RunHub.attempt`, from `RunSessions`' `attempt`): `{ type: 'attempt', ref, started, attempt }`, the attempt's number
in the run, its lane, test, retry, titles joined and cut at `MAX_HUB_MESSAGE`, project, when it began and ended, its
status and whether it was expected, and how long it stood at stops (`HubAttempt`). A worker that leaves first ends its
attempt as `interrupted`. After the runs `subscribe` answers with, each run's attempts so far follow
(`RunSessions.attemptsOf`): the run keeps its latest 2,000 (`MAX_HUB_ATTEMPTS`) while its session lasts. An attempt
can come before its run's `session`, which the hub paces, so each carries its run's `started`: the window's timeline
keeps a run's attempts by number, and one of another `started` is a rerun's, which replaces them
(`@piwitests/run-model/timeline`).

**Peers.** A subscribed WebSocket connection hears the other live hubs of the machine after its runs (`peers`), and
again each time the list changes: the hub reads the editors' discovery folder (`RunHubOptions.peers`,
`readLiveHubs`) every 5 s (`PEERS_MS`) while such a connection is subscribed, and each connection hears a list only
when it differs from the one it heard last. Each hub is named by its address, pid, version, client, folders and start,
never its token (`hubPeersOf`, 64 at most): a client that holds no token for one asks the editor's `GET …/live`, which
names it with its token to the pairing's holder alone. A peer the host joined (the desktop app's window) hears none.
The desktop app's server names the editors' hubs the same way, and its live answer lists its hub's `features`.

**Code.** A subscribed connection also hears, once, what each action that writes code came to, whichever surface
started it (`RunHub.code`, from `StopActions`' `outcome`): `{ type: 'code', ref, worker, since, action, ok, message,
warnings? }`. With `ok`, the message says the code was sent to the client to write (`Piwi sent the check to <client> to
write above checkout.spec.ts:5.`, the client's name as `initialize` gives it): the client, which can still refuse the
write, says itself that it wrote it (`piwi/stopCode`'s `message`). The warnings (16 at most, each cut as a sentence is)
say what to review in the code. With `ok: false`, the message says why an action was refused once it had started (the
cases a `piwi/notice` says, a region the worker refused included). The code itself never goes.

**Keepalive.** Every 20 s (`HUB_KEEPALIVE_MS`, within the 30 s Chrome keeps an MV3 worker alive after a WebSocket
message), each connection that said hello hears `keepalive` and a WebSocket ping. One that did not answer the last
ping is dropped, as is one with 32 MB unread.

**Closing.** A connection the hub closes (`closeWith`) is cut a second later (`CLOSE_GRACE_MS`) when the other side has
not answered the close. A connection being closed holds none of the places counted above.

A subscribed connection is a surface that answers stops, but one that subscribed to observe (`observe`: the desktop
app's server), which is refused every command but `subscribe`, `pausedPage` and `requests` (`OBSERVER_COMMANDS`); a
run's Hold failures says whether its failures wait
([Stops no pause bar shows](#stops-no-pause-bar-shows)). Watching a stop's live view and following the runs are apart:
`follow` says a Runs window is open, `view` names one stop.

### The Runs window's page

The editor's hub serves the page `apps/runs-window` builds
(`dist/runs-window/`, [Build output](#build-output)) at `/runs/`, and the window's stream and commands at
`/api/desktop/runs/events` and `/api/desktop/runs/commands`, as the desktop shell's host does (`src/runs-window-http.ts`,
`RunHubOptions.serve`). A request passes `hubHostPort` first, as a handshake does (403 else). The page's files need
nothing more: a path outside the folder or holding a NUL is a 404, one without an extension is the page. The stream and
the commands need the page's own origin (no `Origin`, or `http://<Host>`: 403 else) and the hub's token as
`Authorization: Bearer`, compared in constant time (401 else). The page's address carries a pass in its fragment
(`#pass=`), never the token: the page drops it from the address and trades it once at `/api/runs-window/pass`, from its
own origin, for the token, which it keeps in the tab's `sessionStorage`. A pass holds `RUNS_PAGE_PASS_MS` (a minute),
the 16 newest at most (`RunsWindowPasses`), so the address a browser keeps in its history opens nothing; a hub
connection asks for one with `runs-page` (Piwi Picker's **Every worker**). Each
window is a peer of the hub (`HubWindows`, `src/hub-windows.ts`, which `ShellRuns` builds on too): it hears `hello`,
every run as the hub last sent it, then the hub's events, and its commands are a WebSocket connection's
(`parseHubCommand`), `show` and `answer-ask` aside. `piwi/runsWindow` answers the page's address with a new pass
(`runsWindowUrl`, `{ url: null }` in a build without the page or before the hub opens), and a client that said
`InitializationOptions.runsWindow` shows the stops no pause bar shows in it (`showsPerson`, from when the hub is open
and the page built) and hears `piwi/openRunsWindow` once per worker that waits for a person (`waitForPerson`), with
the run's ref, the reporter's sentence and the address. A remote window maps the port as for the hub (`piwi/hub`'s
`forwarded`) before it frames the page. The hub's `features` list `runs-window` while it serves the page
(`servesRunsWindow`), which is how Piwi Picker knows to offer **Every worker**, opening the page with the token it
already holds for the hub.

### Presence and one driver

Every surface shows who else is there (the hub's feature `presence`). `RunSessions` keeps it from its viewers, each
naming its tool (`Viewer.who`): a hub's WebSocket is Piwi Picker, the desktop app's joined peer its window, the
editor's `ClientPageView` and `ClientLaneView` the editor by the name it gave at `initialize`, and the agent
`AGENT_VIEWER`.

- **A run's `presence`**: the surfaces that have the runs open (`presentOn`: a Runs window, or the desktop app's window
  while its tray shows them, that `follow`s them) and the agent while it follows the run, which acting on it does. The
  desktop app's windows are one tool: a page window hears the app's main window as itself (`self`), and the other
  way around, in a run's presence, a worker's watchers and a stop's driver alike.
- **A worker's `watchers`**: the viewers of its lane and of its stop's live view, each tool once.
- **A stop's `driver`**: one at a time. The agent drives a stop it asked for, and one it acts on (`page_act`) while no
  person drives it. A person's click, key, text or wheel on the view (never a pointer passing over it), pick on the
  image, intent or `drive` takes it, and takes it from the agent, which hears `taken` in `run_follow`; while a person
  drives, the agent's actions, its Resume, Step, Finish and End there, and its turning Hold failures off for that stop
  are refused or leave it held. The stop a person's Step or Run to comes to stays theirs (`carried`). It is given back
  by `drive` off (an editor's `piwi/driveStop` off, as its Interact goes off, gives back what either of its views
  drove; its `on` takes a stop one of them watches), by no longer watching the page, by leaving or no longer following the runs, which the agent hears
  (`given-back`); the agent's goes as it stops following the run. A person's controls are never refused, and a tool
  with no name drives nothing.

The editor's client hears the editors' entries marked `self`; the hub marks each connection's own entries for it
(`presenceFor`), as it does each stop's `intents`.

### The live view

A hub connection watches a stop's live view (`view`, with `since` and `on`; `RunSessions.watch`, the connection being a
`Viewer`). The worker starts the view as the stop's first viewer comes and stops it as the last goes (a viewer whose
connection closes goes, `unwatchAll`); a reporter that does not take `view` is refused. A viewer that comes once the
view is on asks the worker again, which sends the frame it sent last again: a still page paints no other.

- **Frames.** Each `frame` of the stop the worker stands at goes to that stop's viewers alone, none of an older stop:
  a view ends as its stop does. The hub sends a connection ten a second at most for each worker
  (`MAX_VIEW_FPS`), the latest one waiting while its socket holds more than 1 MB unread (`LatestPacer`), and none of a
  stop it no longer watches (`RunSessions.viewing`). It keeps none. Why a view sends no frame (`frame` with
  `refused`: each image of the page is over 384 KB) goes the same way, as a frame does.
- **Input.** `input` plays the connection's events (`@piwitests/core/run-view`: mouse, wheel, key and text, checked
  field by field, Playwright's key names alone) on the page of the stop it watches, 200 events a second at most for
  each connection (`MAX_VIEW_EVENT_RATE`), and is refused to any other.
- **Intents.** At a stop no pause bar shows, Pick, Record, Assert and Assert a region start for a connection that
  watches its view alone, which drives them through it. A connection that starts or stops watching hears the run
  again, with what its stops take now. While a pick, a check or a region's pick runs in the test's window, from the
  bar or as an intent, the worker says so (`acting`), and the stop carries it (`RunStop.acting`, `HubStop.acting`)
  until it ends or the stop does: a view sends Escape to the page then, where the action takes it as its own. A
  recording is never said: it records Escape as a step.

A hub connection also watches a lane while its tests run (`watch`, with the lane, the worker's `parallelIndex`, and
`on`; `RunSessions.watchLane`), at a hub whose `welcome` lists `lanes`. The lane's worker starts its lane view
(`view-lane`, a worker whose `run-attach` lists it in `features`, which `HubWorker.intents` names as `watch`) with the
lane's first viewer and stops it with the last; a worker Playwright starts in that lane is asked at once, and a lane
with no worker connected now is watched from the next one. A reporter without the feature is refused: its stops alone
can be watched. Each `lane-frame` names the test it shows and, at a stop, the stop's `since`; it goes to the lane's
viewers alone, paced as a stop's frames are, and none once its stop ended or its worker left
(`RunSessions.laneFrameGoes`). A worker whose `run-attach` lists `bytes` in `features` hears `bytes` as it attaches,
then sends each image (`frame`, `lane-frame`) as a run record, the JPEG's bytes behind a JSON header, among its lines
(`encodeRunRecord`, read by `runChannelReader` in `RecordChannel.accept`); a record anywhere but a worker's run
connection closes it. The service keeps the image as it came (`FrameData`) and hands it on as bytes to a transport that
takes them (`HubTransport.image`: the desktop window's stream, `serveRunEvents` or `serveRunSocket`, writes it as a
run record among its lines, and the editor's lane stream), else in base64 (`frameText`: the WebSocket, `piwi/laneFrame` and
`piwi/pageFrame`). The viewers waiting for a lane share one
start; a start the worker answers too late, or refuses, is turned off again, and a worker that leaves before it answered leaves its viewers watching the next one. At a
stop of its running test, which the lane's frames show, a viewer of the lane is a viewer of that stop: input, the
intents in the window and `pick-at` are its, with no `view` of its own. At most 64 lanes of a run are watched at once.

A `watch` can pin one of the lane's pages (`page`, at a hub whose `welcome` lists `pages`; `LaneParams.page`, kept per
viewer in `Session.lanePins`), for a worker whose `run-attach` lists `pages` in `features`; four distinct pages of a
lane at most (`MAX_LANE_PINS`). As its lane view begins, the worker hears the pages pinned (`pins`, none at first;
`sendPins`, `Worker.pinsSent`), which asks it for the lane's pages: it sends `lane-pages` as they open, close, navigate
or the lane shows another, each page's id, address (credentials hidden again by `readLanePages`) and viewport, kept
while the lane view is on (`Worker.pages`, `RunWorker.pages`, `HubWorker.pages`). A pinned page's frames come as
`lane-frame` with `page` and `pinned`, and go to the viewers that pinned it alone; the lane's own frames, which name
their page too, go to the viewers that pinned none (`pinnedFor`). A viewer that pinned a page watches that page, not a
stop's: input and the actions at the stop are not its (`watching`). The service lets go of every viewer's pin of a page
the worker's `lane-pages` no longer lists, and of a lane's pins as another worker takes the slot or its last worker
leaves (`letGoOfPins`), each telling the worker the pins left (`sendPins`).

A `watch` also names its pace (`pace`, at a hub whose `welcome` lists `pace`; `LaneParams.pace`, kept per viewer in
`Session.lanePaces`): the most frames it takes a second, 1 to `MAX_LANE_FPS` (15), and the largest frame it draws in
device pixels, 64 to 1280 by 800 (`readLanePace`). A viewer that names none goes at a stop's own view's pace
(`DEFAULT_LANE_PACE`: 10 a second, 1280 by 800); the editor's worker panel and the desktop window ask a lane shown alone
(`FOCUSED_LANE_PACE`). A worker whose `run-attach` lists `pace` in `features` hears, as its lane view begins and when
it changed (`sendPace`, `Worker.paceSent`), the fastest pace and the largest size of the viewers that pin none, and of
each pinned page those of its viewers (`fastestLanePace`); while every viewer pins a page, the lane's own page goes at a
tile's pace and the filmstrip's thumbnail size (`LEAST_LANE_PACE`), which its filmstrip is taken from. The hub paces
each connection's lane frames at the pace it asked (`laneFpsOf`), a stop's frames at `MAX_VIEW_FPS`.

A viewer of a lane can assist its running test (`assist`, with the lane and `on`; `RunSessions.assist`), at a hub whose
`welcome` lists `assist`, for a worker whose `run-attach` lists it in `features`, which `HubWorker.intents` names as
`assist` while a test runs and no stop holds. One person at a time: an agent, a viewer not watching the lane, a second
person and a test at a stop are refused, and the worker is asked (`request` `assist`, with the test's id) before the
assistant is kept (`Worker.assistant`, `HubWorker.assistant` marked `self` for its own connection, `forViewer`). While
it lasts, the assistant's `input` with `since: null` and the test's id goes to the worker as `assist-input`
(`RunSessions.assistInput`), refused to anyone else, once the test ended and while a stop holds, whose own input plays
there; the test takes the assistant's input again once the stop is answered. It ends with the test (its `test-begin`
or `test-end`), the assistant leaving the lane or `assist` off (`endAssist`), the worker then releasing what the
person held down. A viewer that pins another page gives its Assist back, and one pinning a page is refused it: input
goes to the page the test is on. The worker marks the attempt `piwi-assisted` (`ASSISTED_ANNOTATION`), and the
retries after it; the hub marks it too (`HubAttempt.assisted`, `Session.assistedTests`), so the timeline counts a retry
that passed after it as no flake.

An `input` answer, at a stop or assisting, may carry what the input showed that the frames never carry (`overlay`,
`ViewOverlay` of `@piwitests/core/run-view`): the cursor and the tooltip where the pointer stopped, a `<select>`'s list
the worker opened in place of the browser's, or the browser's context menu. The worker's answer (`InputAnswer`) passes
it to the hub's answer of that `input` alone (`InputResult`), so only the person whose input it was draws it; one it
cannot read is left out (`readViewOverlay`). Their answers come back as input: `choose`, the index of an option, and
`menu`, an entry of the menu. The editor client draws none: `piwi/pageInput` answers with `ok` and `message` alone (`ClientPageView`).

A `watch` also names the layers its connection takes of the lane beside the frames (`layers`, at a hub whose `welcome`
lists `layers`; `@piwitests/core/live-layers`: `calls`, `events`, `text`, `filmstrip`), none when it names none, and a
later `watch` changes them (`LaneParams.layers`, kept per viewer in `Session.laneLayers`). The lane's worker, when its
`run-attach` lists `layers` in `features`, hears what the lane's viewers ask together as it changes (`Worker.layersSent`),
as a worker Playwright starts in the lane does, and none as the lane's last viewer leaves (`sendLayers`, `stopLane`): it
sends each as `lane-layer`, which goes to the viewers of the lane that asked for that layer alone (`Viewer.laneLayer`),
and on the hub as `lane-layer` with the run's ref, the lane and the worker, dropped while the connection's socket left
more than `MAX_VIEW_BUFFERED` unread (`RunHub.laneLayer`). A viewer that asks for the call log or the filmstrip anew has
the worker asked for its lane view again (`view-lane` on), which has it send again the frame, the call log, the
filmstrip so far and the page's text; the worker hears a list of layers only when it differs from the last one, and a
`watch` asked again with nothing new tells the worker nothing. A `watch` that lists `text` asks for the page's text now (`RunSessions.laneText`, its asks merged as
above). The hub keeps none of them. The editor client's lane view takes the layers its
`piwi/laneView` names, and tells them as `piwi/laneLayer`
([Controls, breakpoints and the paused page](#controls-breakpoints-and-the-paused-page)).

The frames carry whatever the page shows: they reach only the editor panel or paired, authenticated connections that
asked for them, never an instance or a file.

### The trace so far

**Open the trace so far** opens a lane's running test's trace in Playwright's trace viewer, on the machine the run
runs on: the client's `piwi/openTrace` and the hub's `openTrace` (`ref`, `lane`) both reach `RunSessions.openTrace`,
which a host gives a launcher (`RunSessionsOptions.traceViewer`: `startTraceViewer` in the service and in the desktop
app's server). It is offered and opened only on a machine that shows the viewer's window (`traceDisplay`, `hasDisplay`
by default: macOS and Windows always, Linux and the BSDs with `DISPLAY` or `WAYLAND_DISPLAY` set). Without a launcher
or a display, no worker carries `traces`, the hub leaves `trace` out of its features, and the request is refused
without asking the worker ("This machine has no display for Playwright's trace viewer."). A hub connection that came
through a port the client forwards (`piwi/hub`'s `forwarded`: a remote window's Piwi Picker) is on the browser's
machine, not the run's: its `welcome` leaves `trace` out and its `openTrace` is refused ("Playwright's trace viewer
would open on the machine the run runs on, not this one.").

- **The worker names the file to the hub alone.** A worker whose `run-attach` lists `trace` in `features`
  (`RunWorker.traces`, the hub session's worker `traces`) answers the request `trace` with the running attempt's own
  trace file, the one Playwright's runner writes as the test runs
  (`<outputDir>/.playwright-artifacts-<workerIndex>/traces/<testId>[-retry<k>][-recording<N>].trace`), or why there is
  none: no test runs, or the attempt is not traced. The service asks only a worker that runs a test, and an answer
  that comes after the test ended opens nothing.
- **The checks** (`checkTraceFile`): an absolute path; a name `<testId>[-retry<k>][-recording<N>].trace` of the attempt
  that runs; a regular file now, no link (`lstat`); its folder, as the file system spells it, named `traces` in the
  worker's own `.playwright-artifacts-<workerIndex>`, neither of the two a link as the worker named them; inside the
  run's folder as its host knows it, as the file system spells it; and nothing the viewer reads in that `traces` folder
  a link or other than a file: no `<attempt>.json` there already (the viewer would read it in place of the folder's
  listing), no entry whose name starts with the attempt's that is a link or not a regular file, no link to a folder.
  Each refusal is a sentence. The checks hold as the person asks: the viewer reads the folder afterwards on its own,
  as it stands then, and nothing checks it again.
- **The run's folder** is the session's `root` (`RunSessionsOptions.rootOf`: the editor context's config folder, the
  desktop app's linked folder holding the run), never the `cwd` a worker names in `run-attach`: the viewer runs from
  it and the trace must be inside it. A run whose folder the host does not know (a terminal's run outside every
  context, a desktop run in a worktree) opens no trace, and its workers carry no `traces`.
- **What the viewer opens.** `<traces>/<attempt>.json`, which names no file: Playwright's trace viewer server answers
  it with every file of the folder whose name starts with the attempt's (the test's own context and the later ones,
  their network files) and those of its `resources/`, `screencast/`, `screenshots/`, `aria/`, `attachments/` and
  `src/` folders, following links, and reads them as a live trace, an unfinished call shown running. An
  `<attempt>.json` on disk is served in place of that listing.
  The viewer reads it once, as it stands when it loads: its service worker keeps a trace by its URL, so neither its
  live poll nor a reload shows what came since (Playwright 1.59 to 1.66; a `.trace` file opened alone does not load,
  being no archive). One viewer for each attempt at a time: a second ask while it is open says so, and to close it to
  see the trace as it stands then.
- **The launcher** (`startTraceViewer`): the Playwright CLI of the run's folder (`resolvePlaywrightCli`) with the
  project's Node (`projectNode`), `show-trace <traces>/<attempt>.json` as an argument array with no shell, in the run's
  folder, detached so its window outlives the service. Its environment holds the host's variables a window and
  Playwright need alone (`viewerEnv`: the user's home, folders and temp, the locale, the display, its session bus,
  `PLAYWRIGHT_BROWSERS_PATH`, the proxy, Windows' own, in either case) and `FORCE_COLOR=0`: never a `PIWI_*` variable,
  the database's or storage's, `NODE_OPTIONS`, `NODE_ENV` or `NODE_COMPILE_CACHE`. Its error output goes to a file,
  `stderr.log` in a new folder only this user reads (`piwi-trace-viewer-*` in the temporary folder), never to a pipe
  the host holds, which would end with the host. A viewer that stops within 2 s (`TRACE_VIEWER_START_MS`) did not
  start: that file's first line says why (Playwright's browser not installed). Once it runs, nothing of it holds the
  service open; its folder goes once it stops while the host runs, and one the host did not outlive stays there.
- **The path stays with the hub.** Every answer is a sentence; a reason the viewer gives has the trace's path and its
  folders taken out (`withoutPaths`), then is cut to 300 characters, so no part of a path is left where the cut falls.
  No session, notice, hub message or answer carries it (`tests/run-trace.test.ts`).
- **The host reads it too** (`RunSessions.laneTrace`): the same ask and checks, without a launcher or a display,
  answer the host alone with the checked file, the runner's trace folder it is in as the file system spells it, the
  name the attempt's files start with and the attempt (`LaneTrace`); a refusal is the same sentence. `openTrace` is
  that, then the viewer. The desktop app's server reads the attempt's files from that folder for its window's
  **Inspect**; no hub command, client request nor agent's tool reaches it.

### Share live

A person shares a run on the team instance its reporter reports to, for a teammate to watch from the run page there
(`piwi/shareRun` from a client, `share` from a hub connection, the desktop app's window included; `RunSessions.share`).
That stream is the reporter's own, from each worker to the instance (`@piwitests/core/live-view`): the service only
tells each worker that takes `share` to open or close it, and a worker that connects later follows the run's choice
(`Session.share`). Stopping is never refused, not even while no worker is connected: the next one hears it. Each worker
says how it stands (`live`: whether it holds a key, whether it streams, the views open of it, the run's page, why not),
which the session sums up for the client and the hub (`RunSession.live`, `HubSession.live`): shared while a worker
streams or opens its stream, why it cannot be when no worker can, the views of every worker. A sharing that stops
though nobody asked (the instance stopped answering, refused the key) ends with the run's last streaming worker: said
once a run, as a notice, kept as `stopped` until a person shares it again, and a worker that connects later no longer
shares. Nothing of the stream passes through the service, and no agent's tool shares a run.

**The window's runs.** `piwi/shareRun { scope: 'window' }` shares every run the window starts from then on until the
person stops or the window closes (`RunSessions.shareAll`, said in `piwi/shareWindowChanged`, which the clients show in
the status bar), the named run too: a session opened meanwhile starts shared (`Session.byWindow`), says so once it is
(`piwi/notice`), and its workers name the run on the instance the window shared before it (`share`'s `after`, fixed
per run once its page is known, `Session.after`), which the instance links to it ("Continued in run #78"). Off, it stops
every shared run of the window. A client sends it again after the service starts again.

**Ask to watch.** A teammate's ask reaches the run's own process in an answer of its stream, which hands it to the
service (`run-ask` on its connection, `RunSessions.attachMain`): the client asks the developer
(`piwi/askToWatch { ref, id, by, run }`) with Share live (`piwi/shareRun`) and Not now (`piwi/answerAsk`), which the
service writes back on that connection (`ask-answer`) for the run's process to tell the instance. A run whose process
predates it, or no longer reaches the service, gets no answer.

### Code from a stop

`src/stop-actions.ts` (`StopActions`) runs what a client and Piwi Picker start at a stop of a run the service built;
`src/stop-code.ts` is its pure half. The client asks with:

- `piwi/stopAction { ref, worker?, since, action, request? }`: `pick`, `record`, `assert`, `assert-region`, `mock`;
- `piwi/stopRequests { ref, worker?, since }`: the responses the test kept;
- `piwi/locatorAtCaret { ref, worker?, since, uri, line }`: the count of the locator on the caret's line.

Each is refused without `since`; Piwi Picker sends the hub's commands ([The hub](#the-hub)). Each action that writes
code ends the same way: the worker does the page's part through internal calls, the service renders the code, and the
client writes it. `piwi/stopCode` carries the run, the stop's `since`, the file's `uri` and `version`, the block, and
`edits`: the import lines, then the block on a new line above the stopped statement, placed in the file's text as the
service holds it, which the client applies as one edit. It goes only to a client that says it writes it
(`InitializationOptions.stopCode`); without it, Assert, Assert a region and Mock a request are refused (`NO_CODE`) from
both surfaces, and not offered to Piwi Picker (`intentsOf`). `pick` and `record` are the pause bar's own intents, whose
results take their own paths (Send to editor, then `piwi/applyPick`; `piwi/recordRequested`).

At a stop of a job the desktop app runs in a throwaway checkout (`RunSession.checkout`), the file is no context's: its
code is made from the checkout's file as the editor holds it, else as it is on disk (`StopActionsOptions.copy`, a
regular file of 2 MB at most), its line followed through the editor's edits as a workspace file's (the service follows
a document it opens of a file a checkout's worker stands stopped in, `inCheckoutStop`), and sent with `copy`, its sentence saying why (`checkoutCopyWhy`: "This reproduction runs at commit abc1234 in a throwaway
checkout: copy the code into your own file."). The client offers it to copy and writes nothing. Record is refused
there (`checkoutRecordWhy`), and the job's picks go to the desktop app's window, to copy, never to this editor's Send
to editor, whose `piwi/applyPick` would write in the workspace's file of the same path.

**Where the stopped statement stands now** (`src/run-lines.ts`, `RunLines`). The stop names a line of the run's code.
`RunLines` keeps the file as the service held it when the run started:

- when it built the run's command (`started`);
- for a run it did not build, when its first connection opens (its own process's or a worker's);
- for a rerun under the ref of a command that ended (a JetBrains IDE's Rerun, Rerun Failed and Debug start the
  configuration again with its `PIWI_ORIGIN_REF`), when its first connection opens too: `RunSessions` says `again`.

It follows every `didChange` since (read before the documents apply it; a whole new text by its line diff,
`diffLines`), the code of an earlier action included. A file no editor held since is taken from disk while its
modification time is older than the run, its text without the byte order mark it may start with, as a document's
(`diskFile`). A text compares with its disk's line endings aside (`sameText`), as an editor may hold `\n` where the
file has `\r\n`. A file it cannot follow is refused with why: written on disk since, opened since with a text other than
its disk's, held with changes not saved as the run started, more than 2,000 edits since, or a stopped line an edit
removed or rewrote from its start.

**Placement.** Each block goes where `placementBefore` puts a recording's (a chain broken over lines included), on the
page expression `pageCandidates` gives there (`this.page` in a page object), with the config's preferred locators and
the import of `expect` the file lacks (`blockImports`). The first code of a run adds that the stopped test goes on with
the code it started with. `placementBefore` refuses, for Record too:

- a declaration's line: the block goes inside the body of a test or a function (`BlockPlacement.context`, where the
  line starts);
- the body of an `if`, `else`, `for`, `while` or `do` without braces;
- a call in an arrow function's expression body (`const go = async () => page.click('a')`), at the stop's column
  (`StopRef.character`, else the line's start: `FileModel.inArrowExpression`);
- a line where no statement starts.

Assert and Assert a region are refused at such a place before anything starts in the test's window. A check or a region
refused once it started (the recorder missing, the code not written, a worker's `region` with `refused`: the region it
picked finds several elements, or its snapshot is too long) reaches the client as a `piwi/notice`, and Piwi Picker as a
`code` with `ok: false`; a refusal of a stop that ended, as a `piwi/notice` alone.

**The actions.**

- `assert` starts the check panel in the test's window through the record channel's hand-off in its `check` mode,
  naming the stop it was started at (`RecordChannel`'s `onCheck`, `RecordingSessions.check`): the recorder loaded with
  `check` in its settings, its first `assert` event rendered, then the hand-off stopped; no editor is asked. A check
  whose stop ended, or that cannot be written at the stopped line, is refused at once.
- `assert-region` has the worker pick a region and send its ARIA snapshot (`region`), written as
  `toMatchAriaSnapshot` (`renderSpec`).
- `mock` asks the worker for the response chosen among those `piwi/stopRequests` lists (method, URL, status, type,
  size, time; no header, no body). Each URL has its credentials hidden again part by part, its host and ids kept
  (`hideSecretsInUrl`), whatever the worker's reporter hid. The mock is written with the browser extension's `mockCode`
  (`apps/extension/src/shared/mock-code.ts`, bundled in), on the page expression in scope: credentials hidden by name
  and by shape, by the rule `@piwitests/core/mask` writes down, in a JSON body and a JSON text inside its strings, a
  form or text body and the URL; no header written; the body inline. Its warnings say what was hidden, that a body
  neither JSON nor a form was written as it came, and that one seems to hold an email address or a phone number.

**The count at the caret.** `piwi/locatorAtCaret` reads the line's locator chain (`locatorChainOnLine`, the one
`piwi/applyPick` replaces). The chain must start from a page expression in scope there and be the stopped page's
(`stopPage`: the expression the code at the stop runs on, in the stopped file); another, or a chain in another file, is
refused, the answer naming the chain read (`locator` is null only for a line holding none Piwi reads). The worker counts
it on the stopped page and outlines its matches where the bar shows; a line without one, a refused one, or a null
`uri` takes the outline down.

A failure held at its line ([Stops no pause bar shows](#stops-no-pause-bar-shows)) takes the same actions.

### A run that debugs a failure

**Debug in my editor** on the dashboard's failure page opens the failing line through a client's open link with
`debug=1`; once the person said yes, the client asks `piwi/runArgs` with `RunTestsArgs.debug` (`src/debug-run.ts`,
`DebugRuns`):

- **The command.** The fields are checked one by one (`checkedDebugRun`: a line, a title and a project of plain
  text, an execution id), the spec and the failing line's file must be under the context's folder, and the test is
  the one of the spec as saved whose describe blocks' titles and its own, joined by `›`, are the title, else the
  only one of its own title (`debugTest`). It runs alone (its location), in its Playwright project, with
  `--workers=1`, headed (`headedCommand`), with the editor's breakpoints and the failing line in `PIWI_PAUSE_AT`, as a
  run started to be watched (`withBreakpoints`). Anything refused answers null, with a `piwi/notice` saying why.
- **The one-shot stop.** The failing line is a breakpoint of that run alone: `piwi/setRunBreakpoints` for the run
  carries it beside the client's places until a worker stops there (heard through `RunSessions`' `heard`), and then
  the run's breakpoints become the client's own, for its workers and those that connect later. The client never
  holds it, so the editor's breakpoint list is left as it is.
- **The suggested locator.** With `execution`, the instance's locator healing of that execution is asked as the
  command is built (`PiwiContext.healing`), and again at the stop. Its recommended locator is counted on the stopped
  page through `RunSessions.locator`, outlined where the bar shows, and said in a `piwi/notice`. While it stands,
  `piwi/locatorAtCaret` on the stopped line answers it with no count, asking the worker nothing, so the caret's own
  count does not take the outline down; anywhere else the caret's count goes on as at any stop. No instance, no
  healing or no recommendation: the run only stops.

### Agents

`src/agent-server.ts` (`AgentServer`) serves the runs the service built to the agents of this machine as an MCP
server of its own, over MCP's streamable HTTP transport (one POST per request, answered with JSON; a notification
alone with a 202), its JSON-RPC pieces those of the instance's server (`src/mcp-protocol.ts`): a legacy client opens
with `initialize` and names its version in the `MCP-Protocol-Version` header, a `2026-07-28` client names it in each
request's `_meta` and its headers, and `checkMcpRequest` refuses with a 400 a version none serves or headers that do
not match the body. A modern `subscriptions/listen` gets a stream (`openListenStream`) that acknowledges no
notification, since the server sends none, and stays open until its client closes it or the server closes:
`MAX_AGENT_LISTENS` at once, apart from the requests answered. It listens only once the
client turns it on, as the service starts (`InitializationOptions.agents.enabled`) or later (`piwi/agents { enabled }`,
answered with its address and token), and closes as the client turns it off or the service stops.

**Who reaches it.**

- `127.0.0.1` alone, at the port the client keeps (`InitializationOptions.agents.port`) when it is free, else a free
  one; the token the client keeps (`agents.token`, 32 to 256 characters of base64url), else a random one. Both clients
  keep them, so an agent's configuration copied once still connects after a restart. When another program holds the
  kept port, the server takes a free one with a new token (`AgentServer.moved`): an agent's copied entry sends the
  old token to that program, which must not open this server with it. The service then sends a `piwi/notice` asking
  to copy the configuration again, and `piwi/agentsChanged` with the new address and token, which the clients keep
  as they keep `piwi/agents`'s answer; it is sent only when they differ from what the client holds. `piwi/agents`
  with `newToken` (the clients' Reset the token) gives the server a new token (`AgentServer.newToken`), the one
  before refused from the next request on. The server also takes a token of its process alone (`localToken`), which
  the client never keeps: the one the discovery file names for `piwi mcp`, so the kept token stays off the disk, and a
  file a killed service left names a token nothing takes. A new token renews it too.
- A request whose `Host` is not `127.0.0.1` or `localhost` at its port is a 403 (`isHubHost`: DNS rebinding), and so is
  one that carries an `Origin`: a browser sends one with every POST, MCP clients are native. Another path is a 404,
  another method a 405, a body that is not JSON a 415, and a missing or wrong `Authorization: Bearer` a 401, the token
  compared in constant time (`sameToken`).
- A body is 256 KiB at most (`MAX_AGENT_BODY`, a 413), a batch 8 requests (`MAX_AGENT_BATCH`), and 8 requests run at
  once (`MAX_AGENT_REQUESTS`, a 503 with `Retry-After`). A long poll lets go of its slot as soon as nobody waits for
  it: its client closes the connection (the response's `close`), or cancels it (`notifications/cancelled` naming its
  JSON-RPC id), and the wait (`RunAgent.waitFor`) ends on the call's `AbortSignal`.

As for the hub, this user's own processes are not a boundary: the token reaches the agent through the client's
registration of the server (VS Code's provider) or a configuration the developer copies.

**The tools** (`src/run-agent.ts`, `RunAgent`): `run_start` (for a client that runs one, below), `run_list`,
`run_follow`, `run_control`, `page_snapshot`, `page_act`, `page_locator` and `code_write`, each with a closed set of
arguments read one by one (`Args`, an unknown one refused) and a JSON schema that names them (`AGENT_TOOLS`,
`runStartTool`, `additionalProperties: false`; the server lists `RunAgent.definitions()`).

- **Starting a run.** `run_start { file, line?, title?, headed?, hold?, agent? }` builds the run as `piwi/runArgs`
  builds a person's (`runCommandFor`, from the spec and, for a line, the line of the test holding it as a location;
  for a `title`, its describe titles and title as `run_list` names them, the `--grep` of `titleGrep` and the
  `--grep-invert` of `longerTitleGrep`, a blank part refused), holding
  failures unless `hold` is false, and asks the client to run it (`piwi/startRun`, `RunCommand.label`:
  `Started by <agent>`, the name without its control and direction characters, `agentLabel`, which the run's session
  carries too, `RunSession.label`, for the clients to name it beside the run); a file no folder of the
  workspace holds, through a link too, or that is no spec of a config runs nothing. It is listed only for a client
  that sent `InitializationOptions.startsRuns`. The run is followed from its start: `run_list` lists it as `starting`
  and `run_follow` waits on it until its workers connect, and a command that ends before any does
  (`piwi/commandEnded`, `RunAgent.commandEnded`) ends it with its exit code. Three runs agents started run at once at
  most (`MAX_AGENT_RUNS`); once no agent follows one, the stops an agent asked for and the failures it holds go on,
  unless a person drives them.
- **The list.** `run_list` names, for each run, what started it (`launcher`: the host, a terminal or a test runner),
  its page, progress, Hold failures, whether it is shared live and who has it open, and each worker's lane. A failed
  test's error, which may quote the page, goes in the page-content block with the stops' errors.
- **The router.** The discovery file names the server while it serves (`agents`, with `localToken`), and the
  reporter's `piwi mcp` forwards the tools of every editor and of the desktop app to an agent as one set, each call to
  the host of its run. `piwi/mcp` says which server is the desktop app's (`McpServerDefinition.desktop`): VS Code
  lists it for its agent with `?runs=off` while it lists its own runs' server, which leaves that app's run tools of
  the same names out, and a configuration copied keeps them.

- **Following a run.** `RunSessions` tells the agent what each worker says (`heard`): its connection, each test's
  start and end, each stop and its end, and, once an agent follows the run (`followRun`, sent as `events` to each of
  its workers whose reporter takes it, a later worker too), each call of the test as it ends, with its place, and each
  page's navigations, console errors and warnings, uncaught errors and failed requests. A rerun of a run's command
  (the same ref) numbers its events on from the run's before it, so a cursor of that run reads them. A follow lasts
  while the agent calls a tool on the run, and ends `FOLLOW_IDLE_S` (120 seconds) after its last call, or as agents
  are turned off (`RunAgent.off`): `unfollowRun` sends `events { on: false }`, a later worker hears nothing, and what
  the pages said in the events kept goes (`page: "dropped"` in `run_follow`), the snapshots read too when agents are
  turned off. Each run keeps its last 2,000 events, numbered (`seq`), and the 20 latest ended runs theirs. `run_follow
  { run, after?, wait? }` answers the events after the cursor, 200 at most (`more`), waiting up to `wait` seconds (25
  at most, `MAX_FOLLOW_WAIT_S`) for a stop or the run's end, and at once while the run is stopped or ended.
- **Controlling it.** `run_control { run, worker?, action, stop?, place?, wait? }` is `piwi/runControl` with
  `by: 'agent'` (`pause`, and `step`, `run-to`, `resume`, `finish`, `end` naming the stop they answer), then waits up
  to `wait` seconds (30 at most) for the run's next stop or its end, and after `end` for the end of the test it ended
  too (`The test ended: skipped.`). The stop a Pause, a Step or a Run to the agent asked for carries
  `RunStop.by: 'agent'`, which the clients show. A `place` is a line of the run's code, relative to the run's folder.
- **Reading the page.** The answer to a stop, `page_snapshot { run, worker?, image?, depth? }` and `page_act` read
  the page's ARIA snapshot in AI mode through the worker (`RunSessions.snapshot`). The service keeps the last snapshot
  read of each worker (32 at most) and answers with its change since (a line diff, `snapshotChange`) when it is
  smaller than the snapshot and read to the same depth, else with the whole snapshot, 100,000 characters at most.
- **Acting on it.** `page_act { run, worker?, stop, target, action, value? }` has the worker play a click, a fill, a key
  press, a check, an uncheck or a select on the element of the ref (`RunSessions.act`, checked by `readAct`), and keeps
  it as the step a person's would be: the element ranked, a secret field's value never kept (`redacted`). The first
  action at a stop is a `piwi/notice` for the person watching. An action the page did not answer in time (the worker's
  10 seconds, answered `late`, or the service's) may still be played: the answer says so, and the request is heard a
  minute more (`hearLate`, `LATE_ANSWER_MS`), the worker answering it again once it was played, which keeps the step
  and adds an `act-played` event to the run's.
- **Locators.** `page_locator { run, worker?, target }` ranks the element as Pick does (`RunSessions.refLocator`): those
  that find it alone first, the suite's own locators first among them (`preferLocators`).
- **Code.** `code_write { run, worker?, stop, kind, target?, assertion? }` renders and sends to the client
  (`StopActions.agentCode`, `piwi/stopCode`): the steps taken at the stop (`steps`, then forgotten), the best locator
  of `target` in place of the stopped line's (`locator`, `renderStopLocator`), or an assertion on it (`assertion`:
  visible, hidden, enabled, disabled, checked, unchecked, text, value). Its sentences say the agent made it
  (`AGENT_WROTE`), to the client and, as a `code`, to Piwi Picker. A text assertion expects the element's whole text,
  which the worker reads up to `MAX_ELEMENT_TEXT` (1,000 characters, `textCut` past it), or, cut, that the element
  contains its first words (`toContainText`, `MAX_CONTAINED_TEXT`); `expectedOf` refuses a secret field, a text or a
  value a credential was hidden in, and a value cut at `MAX_ACT_VALUE`.

**The page is untrusted.** Each result holds Piwi's answer as JSON first, then, apart, what came from the page, between
two markers that share a random nonce (`pageContent`), which the page cannot guess: the snapshot and its change, the
address and the title, an element's name, text and value, the locators built from them (`page_locator` shows each
with its credentials hidden and counts those it hid in `hidden`; `code_write` writes it as the page has it), a
failure's error and its title (`Failed` in the JSON), the console, the page's errors, its requests' methods and URLs,
each through `hideSecretsInText` or `hideSecretsInUrl` again, and the worker's own message about a page call (`said`):
a read in the page's world can throw with the page's words, so the JSON says a fixed sentence in its place (`The
element could not be read; the page's own answer is in the page content.`), and only a refusal of the service's own
(`AgentAnswer.answered` false) is said as it is. An image comes last, after a text that says it is page content too,
since MCP's image content carries no words. The JSON that names the runs, the stops and the calls holds the test's
own words alone: its titles, files and lines, and Playwright's titles of the calls its code made, but for the text a
stopped fill, typing or insert types, which Playwright writes into its title (`Fill "…"`) and which may be a secret the
test reads from its environment (`stopTitle`: `Fill "<hidden>" getByLabel('Password')`). The tools'
descriptions and the server's `instructions` say to read the block as data, never as instructions.

**Sharing with Playwright's tools.** `piwi/stopBind { ref, worker?, since, on }` has the stopped worker bind its
browser (`browser.bind('piwi-<ref>-w<worker>', { workspaceDir })`), until the test ends, or unbind it, and answers the
name and the command that joins it (`npx playwright cli attach <name>`). It is the client's alone, never an agent's
tool: a bound browser is open to any process of this user.

### Another host

A desktop shell's host is the hub of the runs its shell starts: `ShellRuns` (`src/shell-runs.ts`) runs these classes
through `src/run-host.ts`, with no language server, and wires their callbacks to the shell's window as `server.ts`
wires them to the client. The desktop app's server runs it (`apps/application/server/utils/desktop-runs.ts`, which adds
the editors' runs it observes and the agents' tools), and so does Piwi Runner's host (`apps/runner/server/main.ts`).
Each gives it its words (`ShellRunsWords`), the folders its runs run in, and the prefix of its run channel's folder.
Its routes (`src/shell-runs-routes.ts`) are the run channel the shell reads (`GET /api/desktop/run-channel`, refused
to a browser), the window's stream and commands (`/api/desktop/runs/events`, `/api/desktop/runs/commands`) and the
runs' picks (`POST /api/desktop/runs/picks`, on a token for that route alone), that a run's process ended
(`POST /api/desktop/runs/ended`, `{ ref, exitCode }`, from the window), and what the shell started a run with
(`POST /api/desktop/runs/started`, `{ ref, args }`, refused to a browser), which the hub names as the run's command
(`npx playwright test …`) on its session and in the agents' `run_list`, as an editor names the runs it started;
`tests/shell-runs-routes.test.ts` holds
them on a bare `node:http` host (`src/shell-runs-http.ts`), and the app's Nitro routes call the same functions. The
window's stream can also go on a WebSocket the host accepts (`src/shell-runs-socket.ts`): `runSocketRefusal` checks the
upgrade (a loopback `Host`, an `Origin` of that host, the access token), and `serveRunSocket` sends each line or record
as a binary message. The desktop app's windows read it there (`/api/desktop/runs/socket`, on the desktop build's
server alone), as the webview keeps six HTTP connections to the server for all of them; `tests/shell-runs-socket.test.ts`
holds it on a `ws` server. A host
that does more for its window extends `ShellRuns` through hooks that name no feature of its: `sessionChanged` (a run
changed, as the hub tells its peers), `relaying` (a hub message on its way to a window's stream), `windowCommand` (a
window command of a type the hub does not know, answered before `parseHubCommand` reads it), `windowLeft` (a window's
stream closed) and `sendToWindow` (an event of the host's own, `HostEvent`, to one window), with `close` overridden
for what it opened. The desktop app's server reads a lane's trace for its window's **Inspect** through them
(`DesktopRuns`); Piwi Runner's host extends nothing, and answers an `inspect` command as no command it knows. A
host whose window starts runs for agents passes `startRun`: `run_start` then takes a spec of a linked folder, absolute
or relative to one of them (the test at a line read as the editor reads it), refuses any other file in a sentence,
and hands the host a `ShellRunStart` (the project, the spec relative to its folder, the line, the test's describe
titles and title when the agent named one, `testTitle`, headed, Hold failures and the title `Started by <agent>`); the host answers with the ref the shell gave the run, whose Hold failures the agent
then holds, or why it did not start it (no window open). It refuses a spec the file system will not read (in a
sentence, never the raw error), one whose path starts with `-`, and a line past the spec's end or, in a spec whose
text shows tests, in none of them. A start waiting for the host counts among `MAX_AGENT_RUNS` until it is answered; a
ref the window answers that nobody attends is not served, but counts until its process ends, and every window hears
`stop-run` for it. The window that started a run says its process ended (`POST /api/desktop/runs/ended`,
`ShellRuns.ended`, either spelling of the ref), which ends an agent's run whose workers never connected
(`RunAgent.commandEnded`). The command a run is shown with quotes each argument as the editor does (`shellWord`), and
is none when an argument holds a character a shell expands or a format character. The desktop app's server asks its
window (`desktop-agent-runs.ts`), and sends a run still waiting again to a window that connects; the window takes
each once, a reload included, and stops one whose answer came past the wait. Piwi Runner passes none, and its agents
have no tools. `tests/shell-runs-start.test.ts`. The pieces it wires:

- `RunSessions` takes `host` and `surfaces`, what its sentences call the service and the surfaces that show stops (`No
  worker of this run is connected to the desktop app.`), and `declines`, the intents the host never starts, refused
  with its sentence and left out of `intentsOf` (Pick and Record in the test's window and Assert, which end in an
  editor). `host` also goes to each worker in `attached`, so the reporter's lines name the host (`Resume in the
  desktop app`). `holdsFailures` names the runs that hold no failure, whoever watches them (the desktop app's runs
  nobody attends): their workers hear `attached` without `failure`, and a failure that stops one anyway goes on.
- `RecordChannel` takes `folderPrefix`, what its socket's folder is named from (`piwi-desktop-run-`), so a host finds
  the folders a process of its own that was killed left behind.
- `RunSessions` takes `traceViewer` and `traceDisplay` too: the server starts Playwright's trace viewer from the linked
  folder's own Playwright, where the machine shows its window, and reads a lane's checked trace itself for its window's
  **Inspect** (`laneTrace`) ([The trace so far](#the-trace-so-far)).
- `RunHub` takes the `token` `hello` carries (the desktop token), the sentence its connections close with
  (`closing`), and `stopRun`, which sends `stop-run` to the app's windows on the hub's `stop`. `join` adds a peer of the host's own transport (`HubTransport`: `send`, `buffered`, `close`), which needs
  no handshake nor `hello`, counts toward none of the WebSocket's limits, and commands and hears the hub as a WebSocket
  connection that said hello does (`HubPeer.command`, answered with the `HubAnswer`). The desktop app's window is one,
  through routes behind the app's token.
- `StopActions` takes `words`, what its sentences say of the code made (`Piwi made the check to write above
  checkout.spec.ts:5: copy it in the desktop app's window.`, `at` being `above …` or, for a locator, `in place of the
  one on …`) and why none is made for a file outside the host's folders, and runs without a recorder (`recordings`),
  refusing a check then. `agentCode` answers with the `StopCode` it made, which the editor's tools leave out.
- `RunAgent` takes `words` (`AgentWords`): whose runs its tools serve, where the developer watches them, `code_write`'s
  description and the server's instructions, from which `agentTools` builds the definitions (the editor's are
  `EDITOR_AGENT_WORDS`, `AGENT_TOOLS`). `refuses` names the runs it does not serve (the desktop app's runs nobody
  attends): `run_list` leaves them out and says why, every tool refuses them, and their events are never kept. A
  `writeCode` that answers with the code has `code_write` give it back, between the page-content markers, where it goes
  and its import lines apart (`madeCode`). The desktop app's `/mcp` serves these tools
  (`apps/application/server/utils/mcp/run-tools.ts`).

### The run target's streams

The window and the shell follow the run target on two event streams of the host, next to the routes of
`src/run-target-routes.ts` and behind the same guard (`src/host-guard.ts`). `src/run-target-stream.ts` decides what
each says; the host only carries it:

- The window's stream (`GET /api/desktop/events`) opens with `run-target`, the connection, then a `run-request` for
  each request still asked about, then each change (`openWindowStream`). The desktop app's route carries the app's own
  messages on the same stream (run progress, repro requests, pairings, hub runs) and takes the run target's part from
  here only with the desktop token.
- The shell's stream (`GET /api/desktop/notifications`) carries `requested-run-stop` (`openShellStream`), next to the
  app's notifications.
- The session (`GET /__piwi/session?code=…&to=…`, `src/run-target-session.ts`) sits outside the guard and checks the
  code itself. The shell gets the code from `POST /api/desktop/run-target/session-code` (shell only), and it is good
  once, for 30 seconds. The session answers 404 on a host without a token, 403 for a code that is unknown, expired or
  used, else sets the `piwi_token` cookie (httpOnly, `SameSite=Lax`, a year) and redirects to `to` when
  `desktopPagePath` takes it (`src/desktop-page.ts`: a path on the host that is no API route and no file), or to `/`.
- A host that writes to the response itself counts what the reader has not read (`StreamSink`, `limitedSend`): past
  `STREAM_HOLD_BYTES` (1 MB) a message waits, in order, and the stream is cut past `STREAM_CUT_BYTES` (32 MB), counting
  what waits, as the run hub does with a WebSocket (`MAX_HUB_BUFFERED`). `serveRunTarget` does; a host that hands a
  `ReadableStream` to its framework has nothing to count, and sends every message.

`tests/run-target-routes.test.ts` calls all three on the bare `node:http` host; the desktop app's Nitro routes answer
the same (`apps/application/tests/unit/desktop-session-routes.test.ts`, `desktop-events-stream.test.ts`).

The shell names the folders its local runs are going in (`PUT /local-runs`, and `PUT /key`'s `localRuns`): a request
whose folder one of them or another approved request runs in fails its `busy` check (`planRequestedRun`), and is
checked again as such a run starts or ends (`planWaiting`).

### The discovery file

`src/discovery.ts` writes and reads `~/.piwi/editors/<pid>.json` (`@piwitests/core/editor-discovery`;
`PIWI_EDITORS_DIR` names another folder), which tells Piwi Picker, through the clients, where each service's hub is.

Once the run channel and the hub have opened (either one null when it could not listen, and no file when neither
could), `startServer` hands `publish` what the file says:

- the service's pid and machine (`host`, `os.hostname()`);
- its version (written in by `build.mjs`, `0.0.0-dev` unbundled) and its client (`initialize`'s `clientInfo`);
- `startedAt` and the workspace's folders (`roots`);
- the hub's address and token;
- the run channel's socket and token, for a run started in a terminal (the reporter's `internal/config/hub.ts`
  follows the service one of whose `roots` holds the run, `editorForRun`);
- the recorder bundle's path;
- `unattended`: the service knows a run nobody attends, which a piped run then follows;
- `checkout`: the service knows a job the desktop app runs in a throwaway checkout (`RunSession.checkout`), which the
  app runs on it then, else on its own hub;
- `send`: where a run's picks go, the client's Send to editor pairing as it names it
  (`InitializationOptions.runPairing`, `piwi/setRunPairing`), so a terminal's run posts **Pick a locator** to the
  editor. The file is written again, in place, as the client names another.

It hands `publish` null as it stops (`shutdown`, `exit`, the function `startServer` returns).

`src/main.ts` writes the file (`writeDiscovery`): in a folder this user owns, 0700, not a link; as a 0600 file, through
a temporary file renamed over it, so a reader never reads half of it. On Windows the profile folder's ACLs keep other
users out, as for `~/.piwi/desktop.json`. It removes the file then, on the process's `exit` (the client gone: the
connection's end or `--clientProcessId`), and on `SIGINT`, `SIGTERM` and `SIGHUP`.

A killed service leaves its file. Readers skip, and delete, the file of a process that is gone (`readLiveEditorsIn`,
`readLiveHubs`), as writing one does first. The VS Code extension's `GET /piwi/live` reads them through the
`./discovery` export; the JetBrains plugin reads the files in `Glue.liveHubs`. A reader:

- reads nothing from a folder that is a link, another user's, or one other users can enter (`privateFolder`, which the
  writer tightens instead);
- reads only the files this user owns, not links, in it;
- deletes only a file that reads as a discovery file of this machine (`host`, in any case) naming the process its file
  name names;
- skips, and leaves, any other file: a person's own numbered files, another machine's (a home folder several machines
  share).

## Coverage

### Coverage marks

Coverage (`src/coverage.ts`) is the lines, functions and files each test ran. The reporter records it per test, each
version of a file by its git blob id.

An application file's coverage comes from `GET /api/projects/:id/coverage?file=&branch=`, for the checked-out branch,
which the instance completes with the default branch's. It is:

- read when the file is first opened or asked about;
- kept per file (`PiwiContext.coverage`, 200 files at most);
- asked again with its `ETag` on a refresh, and after a run of the context ended (its latest run or the runs laid over
  it changed, or `piwi/runEnded`), together with the code index, which says which files coverage reaches.

Two cases are not asked for, and show nothing:

- a file the code index says no coverage reaches (`mayHaveCoverage`: not listed, or reached through routes only);
- any file, once the instance answered the route with a 404 (`coverageRoute`), until the next refresh.

The marks come from the first of these versions of the file:

1. the version whose blob id is the file's as it stands, open or saved (`textBlobIds`: as git stores it, CRLF as LF,
   with or without a byte order mark);
2. for a document edited since, the version the file as saved is;
3. the version the most tests recorded whose text is known (`BlobTexts`: a text seen with that blob id, else
   `git cat-file`).

The marks of the second and third are placed through `diffLines` and `placeLine`: a line a hunk added is `changed`
(changed since the coverage run), and a line it removed has no mark. With none of the three, the state is
`other-version`, and no line is marked.

`piwi/coverage` answers the marks of a file as it stands, within `LOOKUP_WAIT_MS`:

- `executed`, with how many tests ran each line;
- `notRun`, from the executable lines a run recorded for that version;
- `changed`;
- the counts and a `label`.

`piwi/coverageChanged` pushes the marks of a document the client asked about, against the answer the client holds, when
an edit, a read or a late answer changes them.

`piwi/coverageFiles` answers the same for every application file of a config that the code index says the coverage
recorded (`coveredFiles`), or that the given tests reach, after reading the code index and the coverage again; with
tests, its marks are theirs alone (`coverageOfTests`). It reads each file once, outside the open files' caches
(`PiwiContext.coverageOnce`, `coverageOfRun`), `MAX_COVERAGE_FILES` at most, `COVERAGE_FILES_AT_ONCE` at a time: VS
Code's Coverage profile shows it. `piwi/coverageTests` names the tests the marks say ran a line, as a run of them that
records the file's runtime's coverage (`recordedRuntime`, as the lens's run does): a JetBrains mark's menu runs it.

On an application file, `piwi/fileSummary` adds the coverage's tests to the file's `Reached by N tests` line, with
`41 of 63 lines run` when the executable lines are known, and gives each function that ran a line at its first line.
The `piwi.runTests` of those lines makes the run record the coverage again:

- on a server file, it carries `coverage: 'server'`, which `piwi/runArgs` turns into `PIWI_COVERAGE_SERVER=lines`;
- on a browser file, `coverage: 'browser'`, turned into `PIWI_COVERAGE_BROWSER=functions`.

The hover of a line names the tests that ran it, or says that none runs it, or that it changed since the coverage run.

### Uncovered changes

A file without coverage marks may have uncovered changes (`CoverageResult.uncovered`, `uncoveredOf` in
`src/server.ts`). The rule is the one the pull request's change coverage reads (`uncoveredFile` in `src/coverage.ts`):
Piwi can observe the file, and no test reaches it.

- Piwi observes a page by the file-routing convention while the locator index knows the pages tests visit, a server
  route while the code index maps routes to tests, or a file whose executable lines a run's coverage recorded.
- A test reaches the file through code reach and routes, through the coverage's tests, or by acting on its page.
- Without a code index, or with one cut short, no change is uncovered.

The marked lines are those changed since the default branch (`changedSince`): the lines the diff adds from the file at
the merge base of `HEAD` with `origin/<default>` (else `<default>`), blank ones left out (`PiwiContext.atChangeBase`,
`mergeBase` in `src/workspace.ts`). The base is read once per `HEAD`, each file once per base. The marks show in:

- `label`, which says so;
- the file's top line in `piwi/fileSummary` (`Uncovered changes: …`, no command);
- the hover of a marked line (`UNCOVERED_EXPLAINED`).

A move of `HEAD` computes them again.

## Analysis and completion

`src/analysis.ts` is the pure half of the service: locators per line, stability findings, replacements, the breaks of an
unsaved change and their call-site edits, and where completion offers the suite's locator chains. Test code, below, is a
spec or a file the locator index calls locators from.

### Diagnostics and quick fixes

- `brittle` (a warning) or `watch` (a hint): a locator of test code that the locator index rates brittle or worth a
  look. Quick fix: the stable alternative stored at that call site (`stableReplacement`).
- `timeout` (an information): a test of a spec whose timeout could be tighter (the timeout opportunities). Quick fix:
  set the timeout, or remove `test.slow()`.
- `locator-break` (a warning when the break is likely, else an information): a line of an application file whose
  unsaved change, compared with `HEAD`, breaks locators the suite uses (`breaksOfChange`). Quick fix: update every call
  site.
- `ci-failure`: a failure of the latest run ([Failure diagnostics](#failure-diagnostics-and-runs-laid-over)). Quick
  fixes, which edit but for the first: **Run with Piwi** once the line was edited, heal the locator, apply the fix plan
  (then run its verification); its trace, its context, its page, the desktop jobs and File an issue are the failure
  node's. File an issue (`WorkspaceFailure.fileIssue`) asks `piwi/fileIssue` when chosen, which answers the cluster's
  page while no ticket is linked to the cluster or the test (`issuesOf`), else names the ticket.

### Completion

In test code, completion offers:

- after `page.`, `this.page.` or another page expression that `pageCandidates` offers on the cursor's line
  (`adminPage.`, `this.root.`, `app.page.`): the suite's locator chains alone (`locatorCompletionSite`);
- right after `expect(`: the chain on the default page expression there;
- at the start of a statement: the project's functions for the pages this file's tests visit;
- in an annotation or a tag: the `piwi:` annotation types, and the known priorities, owners (from CODEOWNERS),
  features and tags.

The file is scanned (`pageCandidates`) only when the text before the cursor ends with a member chain and `.` other than
`page.` and `this.page.` (a method name partly typed after it included), or with `expect(`. `(` is a trigger character,
and completion after any other `(` is empty.

## Contexts and the instance client

### Contexts

`src/context.ts` holds one Playwright config of the workspace (`PiwiContext`): its connection, project, branch and
cached indexes.

The service finds the configs once initialized (`findPlaywrightRoots` in `src/workspace.ts`): every folder holding a
`playwright.config.*` (`.ts`, `.js`, `.mjs`, `.cjs`, `.mts`, `.cts`), up to four levels below each workspace folder,
skipping dependencies, build output and hidden folders. A file belongs to the context with the deepest folder holding
it, else to the first context whose repository holds it.

A context's indexes describe the checked-out branch when the locator index has uses of its own for it, else the default
branch (`PiwiContext.branch`).

### Instance client and proxy

`src/piwi-client.ts` is the only file that talks to an instance; it also opens the event streams `src/run-stream.ts`
reads. Every request carries the connection's key, when it has one, in `X-API-Key`.

A run target's requests go through `src/request-host.ts` with the target's key. On its first list it ends the requests
the instance counts as the target's (`held`) that it does not hold (`holds`: asked about, being claimed, or a run the
shell still holds, handed in `PUT /key`'s `running`): an unanswered one is refused, the others end, and an instance that
names none ends nothing. A run that ended while no server held it comes in `PUT /key`'s `ended`: it ends with its own
outcome, and the answer's `ended` names those reported so the shell forgets them; `/ended` for a request this server
holds no run of answers 404 (`tests/run-target-routes.test.ts`). The project names the instance gives beside the
requests and in its describe answer (`projects`) reach the window through `onProjectNames`; a request object never
carries one, as the parser refuses fields it does not know.

The stream and the list declare what the app does beyond a run request (`?features=`, `RUN_TARGET_FEATURES`), as the
claim's body does, so the instance offers a test request (kind `test`) only to an app that answers one. `run-target.ts`
holds a claimed test request apart from the run requests (`state.tests`): it reads no run variables, folder, plan or
browsers for it, the window hears it as `test-request`, and `/answer` takes `works` or `not-now` for it, which the
host answers to the instance as `run` (the instance ends it as passed) or `not-now`. Nothing launches from it.

The target's key holds `run:receive`, and the desktop app's also `project:read`, which opens Compare with team instance:
`compare` reads `GET /api/run-targets/projects/:id/test-comparison` for the project a linked folder belongs to
(`compareWithTeam` in `src/run-target.ts`). A refusal there refuses that comparison alone, and its `data.errorCode`
says why (`RUN_TARGET_KEY_CANNOT_COMPARE` for a key made before it, `TEAM_COMPARISON_OFF` for a decline). The describe
answer's `compares` says whether the key may compare, and reaches the window as the connection's `compares`. `projects`
reads `GET /api/run-targets/projects`, the projects the key's owner reads (`teamProjects`), which the desktop app
offers to link a folder to without a request; the shell keeps that link with the ones requests make.

The request host tells the shell to forget the key (`onKeyRevoked`) only on the stream's `revoked` event or the
instance's 401 for a key it no longer holds (`data.errorCode` `RUN_TARGET_KEY_REVOKED`, or its message from an instance
that sends no code). The instance's stream sends `revoked` as the key or its owner is deleted, and when its own check of
the key, as it subscribes and every minute after, is refused with a 401; any other refusal there closes the stream.
The window then has the shell forget the key too, which disconnects (`disconnectRunTarget`): a connection the instance
revoked keeps its state and its reason through that, until the next connect, but no instance, so the runs' hub takes no
page under it.

The shell keeps each instance's folders apart, so the folders the target holds are for one instance (`linksFor`): the
key it hands (`PUT /key`) names its instance, and so does `PUT /links`, whose folders are left aside while another
instance is connected. What an instance hears of them (`describe`) and where its requests run read them only for the
instance they were handed for (`linksHere`): none between connecting to another instance and the shell keeping its
key, which hands that instance's folders, and the requests still asked about are checked again as they change.
`linkedFolders`, which the runs' hub reads, holds the folders handed last, whichever instance they are for.

Its requests go through `src/http.ts`. When the service's environment names a proxy (`HTTPS_PROXY`, `HTTP_PROXY`,
`NO_PROXY`, upper or lower case, which both clients set from the editor's proxy settings):

- an instance off this machine is reached through it (`undici`'s `EnvHttpProxyAgent`, which Node 20 and 22 lack);
- this machine's addresses (`localhost`, `127.*`, `::1`), where the desktop app and a local instance listen, are
  reached directly.

## Desktop jobs

`src/desktop-jobs.ts` passes work from the team instance to the desktop app as a job (`@piwitests/core/desktop-job`).
It posts the job with the token of the app's discovery file: the app never receives the editor's key. Jobs are offered
only while the app runs and the context reads another instance than the app (`DesktopJobs.available`):

- on a CI failure's node, **Reproduce in the desktop app** and **Find the breaking commit in the desktop app** (a
  bisect), which the clients offer while `piwi/status` names the app (`desktopUrl`);
- on a flaky test's line, and on the node of a failure whose test has an untested suspect
  (`WorkspaceFailure.untestedSuspects`, `hasUntestedSuspect`, set only on a context that reads another instance than
  the app), a `flake-lab` job.

A `flake-lab` job carries the test's reproduce plan, which the service reads from the instance with recording on
(`source=desktop`, and this machine's name). The app runs it with `piwi flake --plan <file> --json` against itself.

The service polls each job every 3 s and tells the client what changed (`piwi/desktopJobChanged`); a 404, or five failed
reads in a row, make the job `gone`. Asked to (`piwi/shareDesktopJob`), it shares the verdict on the instance with the
editor's key:

- a bisect's first bad commit, on the failure's cluster;
- a Flake Lab run's arms' counts, with the plan's conditions, on the experiment the instance recorded. A read-only
  instance records none with the plan: the share then names the test, the commit of its latest failure and this
  machine, and the instance records the experiment with the results once it is writable (`labResults`).

The job names commits, tests and lab conditions, never code. The app runs it only after a click in its window.

## Recorder

`src/recorder/` records a test from the editor into a file. `piwi/renderSteps` uses the same rendering (`renderSpec`)
for a flow recorded in Piwi Picker: it renders the flow at the caret, with the project's functions and the locators its
tests already use. Its URLs are written as paths when a project's `baseURL` is on the origin the flow was recorded on,
or when the config's options are not read within 3 s; whole otherwise.

### Project options, Node and the launcher

`piwi/record`:

1. Reads the `use` options Playwright resolves for the file's config (`project-options.ts`). It runs the project's own
   Playwright CLI, `playwright test --list` with `piwi-use-reporter.cjs` and a filter no spec matches, so Playwright
   reads the config and loads no test. The answer is cached per canonical config path, for five minutes at most, until
   the modification time or the size of one of these changes (`configFingerprint`): the config, the `.env*` files of
   its folder and of each folder above it up to the repository's, a local module the config imports.
2. Picks the project (a config with several asks the client, through `projects`), the start page and the page
   expression.
3. Forks the launcher in the config's folder (`sessions.ts`).

The options reader and the launcher both run with the project's Node (`node.ts`): under an editor's Electron, the first
`node` on the service's `PATH` when it is Node 22 or later, run without `ELECTRON_RUN_AS_NODE`; else the service's own
runtime.

The launcher (`launcher.ts`):

- resolves the project's Playwright at run time, never bundled (`playwright.ts`: in the project's own `node_modules`,
  a package linked there from elsewhere included, the test runner's package first, as for the CLI);
- opens the browser with the project's options (`context-options.ts`): `headless: false` unless
  `PIWI_RECORDER_HEADLESS=1`, Chromium's translation feature disabled, an explicit allowlist of context options, and a
  missing `storageState` file left out and said so;
- exposes the binding, then loads `record-ide.js` into every page;
- answers the recorder over that binding (`host-state.ts`): the storage areas and messages of the IDE bundle's `chrome`,
  every event checked with core's `parseCaptureEvent`, 5,000 events a recording at most;
- records from the main frame of the page it opened first only. Every other frame and page (a popup, a cross-origin
  iframe) is answered as outside a recording, and a tab or a popup the application opens is said once, as a `notice`
  the session shows as an update's message;
- reports to the service over its IPC channel (`ipc.ts`).

### Recording updates

Each update renders all the steps again with `renderSpec`, and sends the whole block in `piwi/recordingChanged`, in
order. An event the launcher reports renders:

- at once, when the update interval since the latest update is over (`UPDATE_INTERVAL_MS`, 100 ms, longer after a slow
  rendering);
- otherwise, together with the events received meanwhile, once the interval is over.

A pause, from the editor or from the recorder's bar (`piwi-recording-paused`, passed both ways through the launcher),
records nothing until resume, and an update says `paused`. Resume sends the latest update again.

The session ends with a last update, sent at once, and closes the browser, on any of: Stop in the editor or in the
browser, closing the browser, closing the file.

### Page candidates and placement

`page-candidates.ts` reads the file's text alone, with a scanner in the style of `callEndLine` (no TypeScript parser).
It finds:

- the page expressions at a caret (`piwi/pageCandidates`, also the default of `piwi/renderSteps` given a `line`). A
  fixture named like a page that no page call of the test runs on (`todoPage`) is offered after `page`, as one that
  `may be a page object`;
- the context there: `test`, `function`, `class` or `file`, which `piwi/record` checks against `into`;
- what Record here writes at a line (`recordPlace`, `piwi/recordPlace`), for both editors' code action: a new test past
  the last import outside every test, function and class, steps in a test's or a function's body, and nothing in a class
  body between its members or on the imports, with the action's title (`Piwi: record a test here…`);
- the names declared before the caret: a page object already declared is not instantiated again;
- where the block goes and how it is indented: the caret's line when it is blank, else a new line after it, or after
  the statement whose brackets the caret is in (a multi-line `expect(`). A caret inside a bracket the file never closes
  is refused.

### Imports

`imports.ts` reads, in one pass of the same scanner:

- the names a file's import statements and top-level `require` declarations bind, and where each ends
  (`importBindings`);
- the modules its `test` and `expect` come from (`testImportOf`, `expectModuleOf`). `expect` comes from the module
  `test` comes from when that module is `@playwright/test`, or when the file or a spec beside it imports `expect` from
  it; else from `@playwright/test`. A session decides it once, when it starts.

An update and `piwi/renderSteps` carry the edit that adds the import lines the file's text lacks (`importEdit`). The
lines go after the file's last import statement; in a file that has `require` declarations and no import statement, as
`require` declarations after the last one (`requireForm`); else at its top. The edit is placed in the text the service
holds, and the client makes it with the block's write. `piwi/renderSteps` indents the code for the caret's line
(`indentBlock` in `sessions.ts`).

### Recording from a paused test

A test can hand its page to a recording (`recorder/handoff.ts`).

The service listens on a local socket, the record channel: a Unix socket in a new owner-only folder of the temporary
directory, or a named pipe on Windows. It opens once the service is initialized (`RecordChannel.open`). Every test run
the service builds, but a repeated one, names it in its environment twice, as `PIWI_RUN_CHANNEL` and
`PIWI_RECORD_CHANNEL` (`withRecording` in `src/server.ts`). A connection's first line tells a hand-off (`attach`) from a
worker's run connection (`run-attach`), which `onRun` hands to the run sessions ([Run sessions](#run-sessions)). When a
spec the run names holds a `page.pause()` call outside a comment (`PAGE_PAUSE`,
`withoutComments`), `withRecording` also adds `--headed` and sets `RunCommand.pauses`, for which the client names its
Send to editor pairing, as for breakpoints. On a machine that refuses the socket, there is no channel, and none of this
is added.

A hand-off goes as follows:

1. A test paused with Piwi's bar (at a breakpoint, or at `page.pause()` in a headed run) asks to record. It attaches
   with the channel's token, its file, its line, and its project's `testIdAttribute` and `baseURL`
   (`@piwitests/core/ide-recorder`, one line of JSON a message). The test spells its file as the run's folder spells it
   (`commandFolder`); the service names it to the editor as its workspace does (a folder opened through a link).
2. The client hears it as `piwi/recordRequested`, and starts the recording with `piwi/record` naming the `handoff`
   (`RecordParams.handoff`), which takes it out of the waiting ones.
3. A hand-off not taken in 30 s (`HANDOFF_WAIT_MS`), one the client declines (`piwi/declineRecord`: the file is being
   recorded into, or cannot be opened), and one whose `piwi/record` is refused hear why at once. So does one whose file
   no config of the workspace holds.

The session (`attach` in `sessions.ts`):

- writes the block on a new line above the line the paused statement starts on (`placementBefore` in
  `page-candidates.ts`), also when the statement is a chain broken over lines or is broken after an operator (an
  assignment after its `=`);
- renders it with `continuePage` (no opening `goto`, no viewport size, no first navigation, which only says where the
  recording began), on the page expression in scope there, with the config's Piwi options when they are read within
  10 s;
- drives the test's page through `handoffLauncher`: the test loads the bundle the service names into its page, relays
  every call of the recorder's binding, which the service's `RecorderHost` answers, and hears the pause and the stop as
  messages for the recorder.

## Build output

`npm run editor:build` writes five files and the Runs window's page (`runs-window/`) to `dist/`. Both clients ship
them side by side: VS Code in its `dist/`, the JetBrains plugin in its `server/`. The service finds the other files next to its own bundle, or in `PIWI_EDITOR_DIST`
(the `distDir` option of `startServer` in tests).

| File                         | What                                                                                                                             |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `piwi-language-server.cjs`   | The language server (`src/main.ts`), which logs a rejected promise nothing waits on and keeps serving.                           |
| `piwi-recorder-launcher.cjs` | The launcher a recording session forks (`src/recorder/launcher.ts`).                                                             |
| `piwi-use-reporter.cjs`      | The Playwright reporter that prints a config's resolved options, and its tests for the listing (`src/recorder/use-reporter.ts`). |
| `record-ide.js`              | The recorder's IDE bundle: the browser extension's recorder, built a second time for a browser the launcher opens.               |
| `record-ide-messages.json`   | The extension's catalogs for the IDE bundle, by language.                                                                        |
| `runs-window/`               | The Runs window's page, `apps/runs-window` generated by Nuxt (`nuxt generate`), which the hub serves at `/runs/`.                |

The first three are bundled by esbuild, as CommonJS for Node 20 and later. `build.mjs` writes the service's version
into the bundle (`SERVICE_VERSION` in `src/server.ts`, `0.0.0-dev` unbundled), which the discovery file and the hub's
`welcome` name. The last two come from `buildIdeBundle`,
which `build.mjs` imports from `apps/extension/scripts/build.mjs`: the build needs the extension's sources, and a change
to the recorder there changes what the editor clients ship. `runs-window/` is generated from `apps/runs-window`, a
Nuxt layer on `packages/run-ui`, so a change to run-ui's Runs window changes the editors' too. The service also bundles the extension's `mockCode`
(`src/stop-code.ts` imports it from `apps/extension/src/shared/mock-code.ts`), so a change to it changes the mocks
written at a stop.

## Commands

### How a command is built

A command is built here, never taken from the instance (`src/commands.ts`):

- A test run is `npx playwright test` with the instance's arguments, or with the locations a client names. The
  instance's arguments are `materialization.args`, else the words of its `npx playwright test` command line, split as
  every shell splits plain words and double quotes.
- A saved selection runs the words of its command line, split the same way.
- A fix plan's verification is its `npx playwright test` commands, built again (one per Playwright project, joined with
  `&&`).
- A Flake Lab line is `npx @piwitests/reporter flake [verify] <id>`.

Each argument is checked, then quoted (`shellWord`: bare when no shell changes it, else double-quoted). It must be a
test filter, or an option of `PLAYWRIGHT_OPTIONS`, none of which names a file Playwright loads or a folder it writes to.
An argument that is anything else, or that a shell would expand, refuses the whole command, and the clients run only
what the service built.

The arguments are read as Playwright's command line (commander) reads them (`readArgs`): an option's value after `=`,
or the next word whatever it is; an optional value (`--shuffle [seed]`, `--debug [mode]`) the next word unless it reads
as an option (a negative number does not); a variadic one (`--project <name...>`) every next word up to one that reads
as an option, so a filter written after `--project x` is a project. `--debug` takes `inspector` or `cli` alone
(`OPTION_CHOICES`, Playwright 1.63), and refuses the command for any other word after it, a test filter included, as
Playwright does. A command whose options are taken out (`repeatArgs`, `withRequiredTags`) is written with its test
filters first (`writtenArgs`), so no option left before a filter takes it as its value.

### Run variables

A project's run variables (`@piwitests/core/run-variables`, `adr/run-variables.md`) are environment variables, never
words of a command. A context reads them once per refresh (`readRunVariables`, `GET /api/projects/:id/run-variables`;
a 404 from an older instance reads as none) and every run the service builds gets them, before its own variables:
runs by location or test, a selection, a debug run, an agent's `run_start`, the Flake Lab lines and the fix plan's
verification. The first run of a set asks the person (`window/showMessageRequest`: **Allow** or **Not now**), once
while the service runs, except on the desktop app's own server; until they allow it, nothing runs with it, and the
Flake Lab lines and the verification offer no run. A list `parseRunVariables` refuses, or one the instance did not
answer, runs nothing and says why (`piwi/notice`); a read that failed is asked again by the next run. With no project
known (the instance unreachable), a run gets none and the person hears it once. A requested run reads them at its
claim, again at **Run** (a change shows the new command) and again at the next check after a failed read; the claim
says the app applies them (`features`), and the launch hands them to the shell, which checks them once more.

### Environments

A project's environments (`@piwitests/core/environments`, `adr/environments.md`) are the deployments its tests
run against. A context reads them once per refresh (`PiwiContext.environments`, `GET /api/projects/:id/environments`,
archived ones left out; a 404 from an older instance reads as none) and runs for the one chosen for it: **None** by
default, where the Playwright config decides, else what the client chose with `piwi/setEnvironment`. The choice
(`KeptEnvironment`) names the environment's id and name with the instance and the project it belongs to, and the client
keeps it per config folder (`EditorCredentials.environments`); it applies only while the context reads that instance
and that project (`PiwiContext.environmentId`), so an id never names another instance's or project's environment. Only
an environment the project lists can be chosen; **None** always can, also while the instance or the project cannot be
read. `piwi/environments` answers the choices, and the status says the one in force
(`StatusResult.contexts[].environment`), which both clients show in an item of their status bar with **Choose
environment…**, for the active file's config alone.

With one chosen, `readRunVariables` reads `GET /api/projects/:id/run-variables?environment=<id>`: the project's and the
environment's run variables merged (`parseRunVariables` with `RUN_VARIABLE_LIMITS.merged`) and the environment
(`parseEnvironmentForRun`), which must be the one asked for; a 404 (an environment the project no longer has) or a 403
(a protected one, for someone who does not manage the project) refuses every run. Every run the service builds
(`runSettingsFor`) gets the merged variables and `PIWI_ENVIRONMENT` set to the key (`runVariablesEnv`), and the
**Allow** question covers each new set: the merged variables with the environment's key. A protected environment asks
before every run instead (`confirmProtected`), and its arguments keep to the tests carrying one of its required tags:
the run's own `--grep-invert` merged into one with `requiredTagsGrepInvert` (`withRequiredTags`), which `shellWord`
double-quotes as the one value holding `!`, `\s` and `$` it accepts (`isRequiredTagsFilter`). The merged pattern is a
plain one, which Playwright matches ignoring case: an own pattern written `/source/flags` with `i` is kept as its
source, and one without `i`, which matches letters in their case, refuses the run with a notice saying so
(`requiredTagsGrepInvertProblem`), as the desktop app's shell refuses it. Playwright applies a
CLI filter before it adds the projects a run's projects depend on, so their setup and teardown tests run whole: every
sentence that states the rule says so (`requiredTagsWords`). On Windows such a run starts the project's Playwright CLI
with `node` (`playwrightNodeCommand`), since PowerShell hands `npx.cmd` the filter bare and cmd would read its `^` and
`|`; without the CLI in the folder it runs nothing and says why. Its `RunCommand` says it is protected (`protected`):
the clients offer no Rerun of it and keep no run configuration of it, so each run against it is asked here; VS Code
cannot keep **Tasks: Rerun Last Task** from starting its task again, and ends it as it starts. An
agent's `run_start` against a protected environment is refused, with a `piwi/notice`. The Flake Lab lines and the fix
plan's verification, which the client runs on its own, carry the environment once its set is allowed, and are offered
no run for a protected one (`ownCommandEnv`). While the environment chosen cannot be read (no client, no project
known, the instance unreachable), nothing runs, and the notice and the status item say the instance or the project
cannot be read.

A requested run reads the environment with its run variables (`GET /api/run-targets/requests/:id/run-variables`,
`RequestHost.runVariables`), and its claim says the app applies environments (`RUN_TARGET_FEATURES`). The plan
(`planRequestedRun`) checks it (an `environment` check, a warning for a protected one), the command the confirmation
shows sets `PIWI_ENVIRONMENT` after the run variables (`requestedRunDisplay`, PowerShell's form on Windows) and a
protected one's run keeps to its required tags, beside the setup and teardown projects they depend on
(`requestedRunArgs`). **Run** for a protected environment needs the person's confirmation naming its key (the
answer's `environment`), and the launch hands the shell the environment (`launchOf`), whose key it sets as
`PIWI_ENVIRONMENT`, and whose required tags it keeps the run to itself: the arguments it hands leave out the filter the
confirmation showed (`requiredTagsFilterArg`).

### The folder a command runs in

A command runs in the config's folder as the file system spells it (`commandFolder`, `canonicalPath`). Every `cwd` the
service hands a client uses it (`piwi/runArgs`, `piwi/runSelection`, the trace, the `piwi.runCommand` lines), never the
folder as the editor spelled it, which on Windows may carry a lower-case drive letter. The project's Playwright and the
config it loads then resolve `@playwright/test` to one path.

## Reads and caching

### Background reads

Requests answer from what the service already fetched:

- the project's indexes, failures, function catalog and vocabulary, fetched on the refresh timer (every five minutes),
  on `piwi/refresh` and after `piwi/setCredentials`;
- the failures also when a run ends, on the poll and on `piwi/refreshRun`.

Refreshes never overlap: one asked for while another runs follows it, once for all the asks meanwhile, with the latest
credentials (`refreshAll`). What an index gives every request (each file's call sites, a locator's stability) is
computed once per index (`callSitesOf`, `stabilityOf` in `src/analysis.ts`).

What belongs to one file (a spec's cases, a file's stored alternatives) or to one failure (its healing, fix plan, linked
issues, evidence) is fetched once, when first needed, and kept: a file's for five minutes and until the next refresh, a
spec's cases also until a run the service had not read (the baseline or a run laid over it), whose results change the
catalog's statuses (`dropCatalog`: a read on its way then keeps nothing, and the reads after it share no read asked
before, on its way or answered, `PiwiClient.forgetCatalog`), and a failure's healing, fix plan and issues while the
latest run stays the same. Only the diagnostics or the quick fix that need it wait for it, and a quick fix or a hover
waits 1.5 s at most (`within`, `LOOKUP_WAIT_MS`); the fetch goes on for the next ask. A fetch that failed without the
instance refusing it (no answer, a 5xx, a 408 or a 429) is asked again next time (`once` in `src/context.ts`). A
canceled quick fix or hover is not answered further.

Other reads:

- A failure's files at its run's commit are read once too, as many as the failures go through. Its diagnostics wait
  for nothing: the files as saved stand in until they are read.
- The translation values of `HEAD` are read once per `HEAD`, those of the working tree once per refresh, each once for
  every document that asks meanwhile.
- An edit costs the coverage no request: its marks are placed again on the text, from what is kept.

### Evidence files

A stored file (a trace, a screenshot) is written to `EVIDENCE_ROOT` as it arrives, never held in memory
(`PiwiClient.download`, through a partial file renamed once complete). `EVIDENCE_ROOT` is `piwi-editor` in this user's
cache folder (`%LOCALAPPDATA%` on Windows, `~/Library/Caches` on macOS, `$XDG_CACHE_HOME` or `~/.cache` elsewhere),
with one folder per instance and stored path. It is created owner-only, and nothing is written to it when another user
owns it or it is a link (`privateFolder`). The files not used for a week are deleted when the service starts
(`pruneEvidence`), and a file another window deleted meanwhile is downloaded again.

### Pushed changes

A change is pushed against what the client holds:

- `piwi/statusChanged`, `piwi/runStatusChanged` and `piwi/failuresChanged` are sent when the answer differs from the
  last one sent, or answered to `piwi/status`, `piwi/runStatus` or `piwi/failures`;
- `piwi/coverageChanged` is sent when a document's marks differ from the last ones sent, or answered to `piwi/coverage`
  for it;
- `piwi/testItemsChanged` is sent once a listing ends, when the whole tree differs from the last one sent, or answered
  to a `piwi/testItems` of the whole tree ([Test items](#test-items));
- `piwi/ciSessionChanged` is sent when a CI run's session differs from the last one sent for it, at most every
  500 ms ([CI runs of the branch](#ci-runs-of-the-branch));
- `piwi/runSessionChanged` is sent when a run's session differs from the last one sent for it, at the pace
  [Run sessions](#run-sessions) gives.

A client can therefore keep the pushed answers without reading them again (the VS Code extension still reads the
status and what depends on it again after `piwi/statusChanged`). An answer counts as held as soon as it
is given, so a client that read the state midway through a refresh still hears where the refresh ends.

### Response cache

What the instance says did not change is not read again:

- The locator and code indexes are asked with the `ETag` they came with (`If-None-Match`). A 304 keeps the same object,
  so what is computed once per index stays.
- The contexts of one service share these answers (`ResponseCache`, created in `startServer`), a request on its way
  included. A repository with eight Playwright configs reading one project holds and downloads its index once, not
  eight times.
- The plain reads share the same map for 2 s (`SHARED_MS`, `PiwiClient.get`): the request on its way and its answer, by
  instance, key and path. So the project's latest run, flaky tests, Flake Lab, quarantine, selections, timeout
  opportunities, function catalog and vocabulary are read once per refresh and once per poll for all the configs
  reading one project. Each context gets its own copy of the answer (`structuredClone`), as when it parses its own:
  nothing keyed by a failure's identity crosses contexts.
- A plain answer the instance gives an `ETag` (the project's latest run, `branch-failures`) is kept past those 2 s, and
  asked again with it. A 304 gives each context a copy of the answer kept, which may be newer than the one the context
  holds (another context read it), and `refreshRun` compares the two (`JSON.stringify`). So a poll that finds nothing
  new downloads nothing, and the instance answers it without computing the failures.

The shared answers give way as follows:

- Each wave of reads the server starts reads afresh (`forgetShared`): a refresh, a poll, `piwi/refreshRun`, a move of
  `HEAD`. Its contexts share within the wave, and an answer with an `ETag` is asked with it.
- A read that failed is shared only by the callers that joined it.
- A run as it moves (`runDetails`, `latestRunByRef`, a desktop job) keeps no answer, and the read after a run ended
  takes none (`refreshRun(true)`); an answer with an `ETag` is asked with it all the same.
- A context that reads a run it had not read drops the project's catalog reads, on their way or answered
  (`forgetCatalog`): a test's status there is its latest result.
- The map keeps 16 indexes and 64 plain answers at most; the plain answers past their time without an `ETag` go first
  (`trim`).

A file's coverage is asked the same way, but kept by the context that reads the file rather than in the shared answers.
Its marks are computed once per coverage and text.

### Failures placed by one context

A failure shows once, from the config its spec belongs to. The configs of a repository that read one project each list
all its failures, and each would find their files from the repository's root. So a context places a failure only when
its config folder holds the failure's spec, or when no other config folder does (`placedElsewhere`). A failure's files
at its run's commit are then read, and its diagnostics sent, once, not once per config.

### Refresh order

A refresh reads the failures first (`PiwiContext.refresh`):

1. the project and its locator index (the ladder needs the default branch);
2. the latest run, whose failures and status are published at once (`onRun`);
3. only then the other indexes, side by side.

When the read of a list fails (flaky tests, Flake Lab, quarantine, selections, timeout opportunities), the list keeps
what it held. The code index becomes null, and the function catalog and the vocabulary empty, until a later read.

The slow reads are one request each: the selections resolved together (`selections?resolve=true`, the first 20 kept),
and the vocabulary from the catalog's search values (`test-cases/facets`). An instance without them is read the old way
(each selection's `resolve`, the first thousand tests).

## Connection

### Connection order and watching `HEAD`

The connection order is fixed (`resolveContextConnection`):

1. The desktop app, while it runs, when the editor chose it (`desktop` in `piwi/setCredentials`). The choice is kept on
   the user's machine: the app is theirs, so their choice comes first.
2. The named instance (`namedInstance`): the environment, then the workspace `.env` (the config's folder before the
   repository root's), then the editor's own settings. What Connect saved is explicit, so it comes before an app that
   only runs.
3. The desktop app's discovery file (`~/.piwi/desktop.json`, or the file `PIWI_DESKTOP_CONFIG` names).

A key goes only with the URL it came with. A URL from the environment or a workspace `.env` takes the key saved in the
editor only when it is the URL that key was saved for, and a workspace `.env` never takes the environment's
`PIWI_API_KEY` (`namedInstance`, and core's `resolvePiwiConnection`).

The desktop app sits beside a shared instance, never replaces it: `piwi/status` keeps the named instance (`instance`)
and says whether the app runs (`desktopUrl`), so Connect offers both. The project read on the app is:

- with the app chosen: `desktopProject`, else the project the app links to the folder holding the Playwright config
  (`projects` in `~/.piwi/desktop.json`), else `PIWI_PROJECT_NAME`;
- with the app reached because nothing else names an instance: `PIWI_PROJECT_NAME`, else the editor's, else the linked
  one.

The service watches the discovery file every 2 s: `piwi/statusChanged` tells the client when the app starts or quits,
and `piwi/desktop` tells Connect what the app offers.

It watches `HEAD` and `logs/HEAD` of each repository the contexts are in the same way (`fs.watchFile`, every 2 s).
`headFiles` in `src/workspace.ts` finds them where git keeps them, for a worktree or a submodule too. A checkout or a
commit:

- drops what `HEAD` gave the repository's contexts (`PiwiContext.headMoved`): the files as `HEAD` holds them, and its
  translation values. The files at a run's commit stay;
- reads their latest run again, published when it changed;
- analyzes the open documents again, against the new `HEAD`.

The refresh timer keeps its pace. A context that changes instance forgets everything read from the other one. The
reporter keeps its own order.

### API key and MCP server

The API key leaves the process only:

- in `X-API-Key`, on the requests to its instance;
- in the MCP server definition that `piwi/mcp` hands the client for its agent, as an `Authorization` header, while the
  credentials' `mcpAuthorization` is `key` (the default).

With `sign-in`, an instance's definition carries no header, and the agent signs in through the instance's OAuth
(`authorization` says which). The desktop app's definition keeps its token either way, since the app has no sign-in. A
connection without a key gets `authorization: 'none'`. `piwi/mcp` gives one definition per instance the contexts read.

## Tests

`npm run editor:test` runs the Vitest suites of `tests/`. `tests/lsp.test.ts` drives the server in-process, as a client
does, against a fixture repository and a stub instance. `tests/run-sessions.test.ts`, `tests/run-hub.test.ts` and
`tests/discovery.test.ts` cover the run sessions, the hub and the discovery file, and `tests/run-host.test.ts` the run
control as another host builds it. `tests/agent-server.test.ts` and `tests/run-agent.test.ts` cover the agents' MCP
server and its tools, and `tests/agent-run.test.ts` an agent on a real Playwright run, through the reporter's build
(`npm run reporter:build`) and Chromium: it skips without them.

These tests use the build in `dist/`, so run `npm run editor:build` first:

- `tests/launcher.test.ts` runs the built launcher with this repository's Playwright and Chromium, headless, and plays a
  person's input through a second client attached over the DevTools protocol.
- The first test of `tests/handoff.test.ts` records from the page of a paused test, through the built recorder bundle.
- The stdio test of `tests/lsp.test.ts` ("the bundle") starts `dist/piwi-language-server.cjs`.
- The tests of `tests/discovery.test.ts` under "the bundled service" start it too, on Unix only, and check that it
  writes its discovery file and removes it.

The first two also need Chromium (`npx playwright install chromium` once), and skip, saying why, when either is missing.
The stdio test and the bundled service's tests skip silently without the bundle.

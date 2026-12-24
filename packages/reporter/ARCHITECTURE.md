# Reporter architecture

A map for contributors. The `@piwitests/reporter` package collects Playwright
test results and sends them to a Piwi server. It also ships the `piwi`
command line (`src/cli/`) and the agent skills that `piwi init` installs
(`templates/skills/`). The rules to follow when you change it are in
[`AGENTS.md`](AGENTS.md).

## Public and internal code

If it's exported from **`src/index.ts`** (the `.` entry, the package's single
public surface), it's the **public API** and changing it is a breaking
change. Everything under **`src/internal/`** is private plumbing, except the
capture modules the dashboard's own tests import (see [Build output](#build-output)).

| Public surface                                                       | Where                                                                | What                                                                                                                                    |
| -------------------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `PiwiDashboardReporter` (default + named)                            | `public/reporter.ts`                                                 | the Playwright reporter                                                                                                                 |
| `wrapConfig`                                                         | `public/config-wrapper.ts`                                           | injects the reporter and the global setup into a Playwright config                                                                      |
| `createGlobalSetup`                                                  | `public/global-setup.ts`                                             | registers the run before the user's own `globalSetup`, after checking the `baseURL` of each top-level project when `checkBaseUrl` is on |
| `resolveSelection`                                                   | `public/selection.ts`                                                | resolves `PIWI_SELECTION` from an ESM config, returns a grep and stamps the run                                                         |
| `piwiStep`                                                           | `public/step.ts`                                                     | names a step of the run outside its tests, timed around a function or measured elsewhere                                                |
| `piwiFixtures`, `extendPiwiFixtures`                                 | `internal/capture/capture-fixtures.ts`, re-exported by `index.ts`    | the capture fixtures (imported from `@piwitests/reporter`)                                                                              |
| `piwiAiFixtures`, `extendPiwiAi`                                     | `internal/ai/ai-fixtures.ts`, re-exported by `index.ts`              | the AI-step fixtures (`page.piwiLocator`, `page.piwiRun`), replayed from committed artifacts                                            |
| `PiwiDashboardOptions`, `PlaywrightTestConfig`                       | `public/options.ts`                                                  | the options type (types)                                                                                                                |
| `PiwiFixtures`, `PiwiWorkerFixtures`, `PiwiAi`, `AiMode`, `AiOnMiss` | `internal/capture/capture-fixtures.ts`, `internal/ai/ai-fixtures.ts` | the fixtures' types                                                                                                                     |
| `ResolveSelectionResult`, `ResolveSelectionOptions`                  | `public/selection.ts`                                                | `resolveSelection`'s types                                                                                                              |
| `MeasuredStep`                                                       | `public/step.ts`                                                     | `piwiStep`'s type for a duration measured elsewhere                                                                                     |
| `PiwiConfig`, `PiwiCodegenConfig`                                    | `public/piwi-config.ts`                                              | the `'@piwi'` section of a Playwright config, which the editor service reads                                                            |

Two **external contracts** beyond the npm API:

- **Wire types** (`types/wire.ts`): the JSON sent to and received from the server.
  The small leaf shapes (`BrowserConfig`, `TestStepEvent`, …) are re-exported from
  `@piwitests/core/wire`. The per-case `WireTestCase` and the stream union stay here,
  kept compatible with the server's `TestCasePayload` and `StreamEventPayload` by the
  dashboard's `wire-shared-drift.test.ts`. A change here is a server-contract change.
- **Side effects**: what a user's suite can observe, listed below.

## Side effects

What the package does to a user's run, process by process.

**Configuration and logs**

- `PIWI_*` env vars (`internal/config/env.ts`). `PIWI_DASHBOARD_URL`, `PIWI_API_KEY`
  and `PIWI_PROJECT_NAME` are also read from the `.env` in the Playwright config's
  folder, below the environment, by the reporter and the global setup alike.
- A requested run (`internal/config/requested-run.ts`): with `PIWI_REQUEST_INSTANCE` and `PIWI_REQUEST_TOKEN_FILE`
  (core's `REQUEST_RUN_ENV`, outside `PIWI_ENV_KEYS`), which the desktop app sets for a run a team instance asked
  for, the instance and the request token beat the config, the environment, the `.env`, the desktop app and an
  explicit `serverUrl`: the run streams there with that token alone, never kept, with no coverage, manifest, code
  reach, environment snapshots or AI authoring. A pair this reporter cannot take (one variable alone, an instance
  not http(s), a token file missing, not this user's alone, readable by others on Unix, or holding no request
  token) turns the reporter off for the run. Its workers get the same: `applyRequestedRunEnv` writes their
  variables last, in `applyOptionsToEnv` (each worker loads the config again) and in `onBegin`, and takes the
  config's server and credentials out of their environment (`tests/requested-run.spec.ts`).
- A run a `piwi` command starts (`run`, `probe`, `flake`, `preflight --run`, `bug`) with `--server-url`, `--api-key` or
  `--project` (`internal/config/command-connection.ts`): `flagsEnv` hands it `PIWI_COMMAND_CONNECTION`, as JSON the URL
  with the key that goes with it or `null`, and the project's name. `resolveOptions` takes them over the config's
  options, the environment, the `.env` and the desktop app, `applyRunOverrides` writes them last for the global setup
  and the workers, and `resolveSelection` reads them too (`tests/command-connection.spec.ts`).
- The capture fixtures for a spec that does not take them (`internal/capture/live-fixtures.ts`): in a worker of a run a
  hub follows (`runChannelRef`: the desktop app, an editor, `npx piwi runs`), `wrapConfig` gives the tests made from
  `test` of `@playwright/test` the capture fixtures as the worker loads the config, before any spec, unless
  `liveFixtures` is off (`givePiwiFixtures`). It wraps `_currentSuite` on the prototype of Playwright's records of
  `test` (`test[Symbol('testType')]`, read as the symbol-keyed object whose `test` is `test`), which every `test()`,
  hook, `describe` and `use` calls as it declares: the record declaring gets one entry last in its fixtures, the same
  entry in every record, its fixtures a copy of `piwiFixtures` so `mergeTests` never drops a user's
  `extend(piwiFixtures)` against it, and a copy an `extend` or `mergeTests` made of an earlier record moves to the end.
  So the record's other entries are those the main process lists it with, in their order, whichever way its spec
  imports `test` and whenever the record was made (in a file the config imports, an ES module): records that share a
  worker in the main process's plan share a pool digest in the worker too, which `FixtureRunner.setPool` requires. A
  record that does not hold every entry of `test`'s own (`_baseTest`, `_utilityTest`, without `browser`) gets none.
  A `test` that holds the fixtures twice (`extendPiwiFixtures`, `base.extend(piwiFixtures)`) runs each once: an
  override that does not ask for itself replaces the fixture of the same name, and of the two that do, `browser`
  patches a browser once and `page` runs as its page alone for a test it ran for (`PAGE_FIXTURE_TESTS`)
  (`tests/live-fixtures-run.spec.ts`, `tests/live-fixtures.spec.ts`).
- `piwi-*` testInfo attachment names (`internal/capture/attachments.ts`), temp files in
  `os.tmpdir()` (owner-only, never written through a link nor waited on as a named pipe,
  and read back only when this user owns them, a check Windows skips: `internal/support/private-file.ts`,
  or a `fs.mkdtempSync` folder), and `[Piwi Dashboard]`-prefixed logs (`internal/support/logger.ts`); on GitHub
  Actions the unprefixed `::notice` lines naming the run's page as it starts and as it lands (`ci-output.ts`); outside
  CI, in a terminal other than a dumb one, the run's page as an OSC 8 link and its progress as OSC 9;4, cleared as the
  run or its process ends (`internal/support/terminal.ts`, `PIWI_TERMINAL_PROGRESS`).
  On Windows the private files (the setup file, the stream buffer, the recovery files, the
  workers' resource census, the run's log, the ARIA sample set) live in `%LOCALAPPDATA%\piwi\tmp` instead
  (`privateTempDir`), a folder of this user's alone, whatever account runs the tests; a
  recovery file an older reporter left in `os.tmpdir()` is moved there on the next run.
- The modules `wrapConfig` adds to a config with a global setup or a global teardown: `global-setup-end-module` after
  each global setup, `global-teardown-module` after the last global teardown. They note the time on `globalThis`
  (`Symbol.for('piwi.runPhases')`) and do nothing else (`internal/support/run-phases.ts`). Playwright tears down what
  began in the opposite order, so the first of the functions they and `global-setup-module` return is where the
  teardown begins, and where a setup that threw, was interrupted or timed out was stopped. The errors of such a run
  reach a reporter only as it ends, the setup's first: a second one fails the teardown. A run stopped as its spec
  files load gets them the same way, and nothing there tells the error of its teardown from theirs, so that teardown
  shows as passed (`tests/run-phases.spec.ts`, `tests/run-phases-run.spec.ts`).

**In each test worker** (the capture fixtures)

- The browser's environment: once per worker and project, the `page` fixture reads the still-blank page through
  `internalCall` (time zone, locale, languages, formatting, media preferences, `browser.version()`) and the test's
  capture attaches it as `piwi-environment` (`internal/capture/browser-environment.ts`). Off with
  `PIWI_COLLECT_ENVIRONMENT_INFO=false`.
- The `__piwiProbeElement` page global, seeded via `addInitScript`
  (`internal/capture/capture-fixtures.ts`), so a capture ships a stub call rather than
  the probe's source. The probe reads an action's element once the action succeeds.
  An action that can take it away (`EARLY_READ_ACTIONS`: a click, a key press, a
  selected option) also reads it as it starts, beside the action, used only if the
  action succeeds: that read stands when the page navigated meanwhile or the action
  ended within 250 ms (`EARLY_READ_TRUSTED_MS`), else the read after the action wins
  when it finds the element (one that waited may have clicked a node the page put in
  place meanwhile). Each probe and ARIA snapshot waits 500 ms at most, on Playwright's
  side too. A click's own checks give the early read the time to end before a
  navigation; a key press that submits at once can still outrun it. While a test runs,
  each new document of a page readies its main world for the probe as it loads
  (`readyProbeWorld`), which lets a read beside such a press often end first.
- The boxed stack prefix `internal/capture/quiet-capture.ts` adds for this package's
  `dist/`, so a wrapped action is located at the test's line.
- The resource ledger's listener on the worker's Playwright instrumentation (its
  `runAfterCreateBrowserContext` hook reports each context the worker opens, from inside
  the call that opened it, and no other: `browser.on('context')`, from Playwright 1.60, also
  reports the contexts another client opens on a browser the worker shares, through
  `browser.bind` or a shared browser server; its `runBeforeCloseBrowserContext` hook marks
  when a context's close began, before its `close` event), its wrappers on
  the browser types' `launch`/`connect` (and `connectOverCDP`), which have no event for the
  browsers they open, put back as the ledger uninstalls, and its wrapper on the
  `sendMessageToServer` of the worker's connection and of each browser it connects to,
  put back as that browser disconnects (internal, feature-checked). The wrapper reads each
  call a test makes to know when and from which line it last used each page, context,
  browser and API request context, a wait on the client until it ends; a page of a
  connection it does not follow has the page methods that count as using it wrapped
  instead (`internal/capture/resource-ledger.ts`). In a worker that can show a view, it
  also tells the lane the page each call or wait on the client lands on (`onTestCallPage`),
  outside that call's async context (`outsideCalls`), so a read the view makes then is an
  internal call of its own, never a part of the test's.
- On Linux, `5` written to `/proc/<pid>/clear_refs` of the processes the worker started,
  at each test's start, which resets their peak RSS for the test
  (`internal/capture/worker-metrics.ts`). In Chromium, a DevTools session on each page
  that outlives its test.
- In a worker with a run connection whose Chromium it connected to on this machine
  (`connectOptions` to a loopback address), a browser session of the worker's that reads
  `SystemInfo.getProcessInfo` once a second, its CPU told as `browser-cost`
  (`internal/capture/browser-cost.ts`).
- The API request proxy (`internal/capture/api-requests.ts`): the fixtures wrap
  `playwright.request.newContext` and hand out every API request context behind a
  proxy that records each call, the `request` fixture's and each browser context's own
  `request` (`page.request`) included.
- Code reach (`internal/capture/code-reach.ts`): a `beforeunload` listener on each
  document of a covered page, added in an isolated world, and a listener on the
  context's in-process server instrumentation that holds a navigation call of the
  page (`goto`, `reload`, `goBack`, `goForward`) as it is about to run, until the
  document it leaves is read, 3 seconds at most; it goes as the page closes.
- With server coverage on (`coverage.server`), the `X-Piwi-Coverage` request ids of each
  test's responses, its pages' and its API calls' (`piwi-server-coverage-requests`).

**The editor's breakpoints** (`internal/capture/pause-at.ts`, a headed local run with `PIWI_PAUSE_AT`)

- Each context stops through `context.debugger` before every call it can stop at, on
  the lines `PIWI_PAUSE_AT` names, and shows the pause bar. The bar's answer is read
  from the `__piwiPauseState` page global.
- `PW_CODEGEN_NO_INSPECTOR` is set in the worker, except while a `page.pause()` it
  leaves to Playwright runs. It wraps `Page.prototype.pause`, so every `page.pause()`
  of the worker's Playwright goes through it; one of a second copy of Playwright does
  not, and stops with neither bar nor Inspector.
- The stops shown (the bar's, and those the run connection holds) end as the test
  function ends, before Playwright's own failure screenshot: through the runner's
  `_onDidFinishTestFunctionCallbacks` (feature-checked), else as the test's page or
  context closes, or at teardown.
- The runner's count of a test function that ended under a stop is set back to what it
  held as the stop began (`_timeoutManager.defaultSlot()`, feature-checked). The call
  the stop let go, and the requests after it, are then waited for, 2 seconds at most:
  before a page or context of the test closes, and at the test's teardown.
- The stops shown, at the bar or in the editor, are attached as `piwi-pauses`.
  `internal/collect/pause-events.ts` sends them with the test's step events, as `pause`
  events: the steps keep their clock, and the step statistics leave the stopped time out.
- A locator picked at the bar is posted to the editor's `PIWI_EDITOR_SEND` address.
- With `PIWI_RECORD_CHANNEL`, **Record** and `page.pause()` connect to the editor
  service's local socket and relay the recorder's binding calls over it
  (`internal/capture/record-handoff.ts`).

**The editor's run connection** (`internal/capture/run-channel.ts`, with `PIWI_RUN_CHANNEL` and `PIWI_ORIGIN_REF`)

- The run's name on it, its `run-attach`'s `ref`, is `PIWI_RUN_REF` when set, else `PIWI_ORIGIN_REF`. The desktop app
  sets `PIWI_RUN_REF` (`desktop-<its run id>`) on the runs it starts, whose `PIWI_ORIGIN_REF` names the failure cluster
  or bug report they were started for; its bundled server is their hub.
- A run whose workers connect to a hub (`runChannelRef` in `internal/config/hub.ts`, which `openRunChannel` reads
  too) says so in its metadata from `onBegin`: `piwiInteractive`, `{ client, ref }` (`runInteractive`), the hub's
  client being the editor it follows by its discovery file's name (`desktop` for the desktop app), else the launcher
  `PIWI_ORIGIN` names. The
  dashboard sends no `test.stuck` for such a run.
- `PIWI_RUN_CHANNEL` names the same local socket as `PIWI_RECORD_CHANNEL`. Each worker
  connects to it in the `piwiResources` worker fixture, before its first test (it waits
  2 seconds at most), and stays connected until the worker ends. The messages are defined
  in `@piwitests/core/run-channel`.
- The first message, `run-attach`, lists what the worker takes (`takes`: the intents
  `pick`, `record`, `assert`, `assert-region`, the queries `requests`, `mock`,
  `locator`, for a viewer outside the page, `view`, `input` and `pick-at`, for an agent,
  `agent` (its requests `snapshot`, `act` and `ref-locator`), `events` and `bind`, and
  the control `end`) and the stops it holds for an editor that shows them (`holds:
  ['failure']`). `pick` needs `PIWI_EDITOR_SEND`, and the intents that record or check
  `PIWI_RECORD_CHANNEL` (`workerTakes`): a run started in a terminal takes neither. The
  list holds 16 entries at most: an editor service released before `agent` reads a
  longer one as none.
  The worker then sends each test's begin and end, each stop it shows, and each stop's
  end (`running`).
- The editor's controls (Pause, Step, Resume, Finish, Run to a line) and its breakpoints,
  which replace `PIWI_PAUSE_AT`, go through the same stop policy as `PIWI_PAUSE_AT`.
- **End the test** (`end`, the editor's control or the bar's button, `endTest` in
  `capture-fixtures.ts`). While the test function runs (its `beforeEach` hooks and the
  fixtures set up before it included), each locator call the proxy delegates carries the
  attempt's end signal among its options, on Playwright 1.62 or later (`takesEndSignal`
  and `withEndSignal` in `pause-at.ts`, beside a signal the test gave, through
  `AbortSignal.any`): End aborts it before the debugger lets the held call go, so
  Playwright gives that call up before it runs. The attempt then stops nowhere more, and
  is skipped by the runner's own `testInfo.skip(true, ENDED_AT_STOP_REASON)` (from
  `@piwitests/core/run-channel`, the reason every surface reads to mark the result ended
  at a stop) as the call rejects, at its next locator call, as a `page.pause()` it stopped
  at goes on, or as its function ends (`_onDidFinishTestFunctionCallbacks`,
  feature-checked, only when it passed). A call the proxy does not delegate (a navigation, a key press, a page's own
  assertion), or any call on an older Playwright, runs first, which the editor hears
  (`notice`). At a failure, or once the function ended (an `afterEach` hook, a fixture's
  teardown), End goes on as Resume does, the result kept; the bar offers it at neither.
  `afterEach` hooks and the fixtures' teardown run as after any skip, and the next
  attempt and test start as they would (`tests/run-channel-end.spec.ts`).
- While the connection is open, a headless run stops too (never under CI or Playwright's
  own debugger): the stop waits for the editor's answer, and goes on if the connection
  closes. In a headed run the pause bar shows as well, and the first answer wins: the
  editor's answer takes the bar down.
- A stop answered in the editor is attached to `piwi-pauses` like one answered at the
  bar. A stop that ends unanswered (the test function ended, its page or context closed,
  or, for a stop whose page the worker cannot tell, any page of its context closed) ends
  the same way with or without a bar, and the editor gets `running`.
- The editor can ask for an image of the stopped page: a JPEG screenshot without the
  pause bar (`withoutPauseBar`, as the agent's image is), at the viewport's size in CSS
  pixels, its secret fields painted over (`maskedImage`), taken through an internal call. It gets none for a stop whose page the
  worker cannot tell (a navigation or a key press in a context with several pages), and
  none of another shape than the viewport's. The live view's frames are painted over as
  the instance's are (`maskSecretFields`). The titles of the stops and calls the run
  channel tells, and the call the pause bar and the terminal name, go through
  `shownTitle` (`hideTypedText`, `hideSecretsInText`, then `hideKnownValues` with the
  attempt's known values as each is sent; each kept until then as `keptTitle` keeps it). A
  stop's `locator` and a failure's `error`, and a call event's `error`, go with those values
  hidden too.
- At a stop the bar shows, the editor can start the bar's **Pick a locator** or **Record
  here** (an intent: a `request` with `what: 'pick' | 'record'` that names the stop).
  `BarIntents` (`pause-at.ts`) hands it to the bar, which takes it as a click on its own
  button: the same picker, the pick posted to `PIWI_EDITOR_SEND`, the same hand-off over
  `PIWI_RECORD_CHANNEL`. The test's window is brought to the front, and the pick or the
  recording ends with the stop. The worker answers at once whether it started. It
  refuses at a stop that ended or is ending (its test ended, its page or context began to
  close), at one no bar shows whose live view nobody watches, at one whose page it cannot
  tell, Record and Assert when
  the run has no `PIWI_RECORD_CHANNEL`, and any intent while a pick, a check or a
  recording runs.
- **Assert** is the same hand-off in its `check` mode, naming the stop: the editor's
  recorder opens the check panel's Check an element alone, and the editor service writes
  the check.
- **Assert a region** is the bar's picker, then the confirmed locator's `ariaSnapshot()`,
  sent as `region` (`region-snapshot.ts`). The snapshot leaves out the value of a field
  that holds a secret (a password field's, or one whose `autocomplete` asks for a
  password, a one-time code or a card's number or code: `SECRET_AUTOCOMPLETE` of
  `@piwitests/core/mask`, read through a locator, so in open shadow roots too) and a
  link's URL holding a credential; a link left without a child ends without its colon,
  so `toMatchAriaSnapshot` reads it. A region its locator does not find alone, or whose
  snapshot is too long, is sent as `region` with `refused` instead.
- At any stop, headless included, `requests` lists the responses the test kept and
  `mock` hands over one of them with its body (`kept-responses.ts`). While the run
  connection is open, the fetch and XHR answers of the test's pages whose type is text
  or unnamed are kept: the latest 50, 256 KB each at most as their `content-length` says
  (one that says none is listed without a size), each as its `Response` in the worker's
  memory alone. A body is read only when `mock` asks for it, through an internal call,
  refused when the browser no longer holds it or it is not text; it is never in an
  attachment, and is dropped as the test ends. Every URL listed or handed over has its
  credentials hidden part by part, its host and ids kept (`hideSecretsInUrl`).
- `locator` counts a chain (`chain-locator.ts`, built through the chain grammar's calls
  alone) on the stopped page, one count after the other, and, where the bar shows,
  outlines its matches, the one before taken down first and the last before the stop
  ends; the answer says whether they were outlined (`outlined`). This outline and the
  pause bar's highlight of the stopped call's element are Piwi's own
  (`highlightAtStop` in `pause-at.ts`). `frameOf` finds the frame the locator enters
  from Playwright's client (`_frame`, `_selector`: the iframe before its last
  `internal:control=enter-frame`, and the selector after it), and `showStopHighlight`
  of `@piwitests/picker-dom` runs there through `evaluateAll`: it draws a box over each
  match in a layer of its own (`[data-piwi-stop-highlight]`, `aria-hidden`), a manual
  popover raised in the top layer on each draw, so it shows above a modal dialog and
  under a transformed `<html>`, kept on the elements as the page moves, the locator
  beside the first. The matches are found anew every `REDRAW_MS` (500 ms), as
  Playwright's own highlight does, so an element the page renders or replaces during
  the stop gets its box; a draw on the same elements leaves the layer as it is. The
  answer counts the boxes that show, none for a match the page does not draw.
  Playwright's highlight is never used, so the test's own highlights and screencast
  overlays, which Playwright draws in its `x-pw-glass`, stay as they were on every
  version. A highlight is taken down by its name (`removeStopHighlight`) in each frame
  it was drawn in, whatever the locator matches there by then, before the test goes on
  and `TAKE_DOWN_MS` at most, and the page keeps its name
  (`__piwiStopHighlightsGone`): a frame that answers only after that draws nothing.
- **The live view**, for a viewer outside the page (Piwi Picker, through the editor's
  hub). `view` shows the stopped page live: its screencast (`page.screencast.start`
  through an internal call, at its viewport scaled to fit 1280 by 800, JPEG quality 60,
  unless a client that came first, the test's video or its trace's images, set its own
  size and quality, which every later client gets; the view stops its own client alone,
  and the video stays whole). Each frame waits for its acknowledgment until an interval
  after the one before it (`FrameAcks`), across the frames Playwright keeps in flight
  (about five on Chromium), so a browser the view alone holds paints ten a second at most;
  a frame that comes while eight wait (another client acknowledges every frame) is
  acknowledged at once. Each goes as `frame` with the viewport in CSS pixels; one like
  the frame before is dropped. One over 384 KB is dropped too, and an image of the page at
  quality 30 goes in its place, two a second at most; when that one is over 384 KB as well,
  the viewers hear once why no frame goes (`frame` with `refused`), until one goes again.
  The latest alone waits while the connection is backed up; the latest sent is kept in
  memory until the view ends, and sent again as the view is asked again (a viewer that
  comes later, which a still page paints no other frame for); none is stored nor attached. Where the screencast cannot start (the test
  runs its own), an image of the page goes twice a second. A still page, its test waiting on a locator, paints no frame
  to try again with: when the screencast gives a view none within half a second (one that sends a frame only as the
  page changes, or one a test's video started first, with none to give yet), or the mask sent none for the latest frame
  (or said why none goes) and the page paints no other within the view's image interval, an image of the page goes in
  its place. Three are tried at most until a frame the page painted goes; none goes when the page painted a frame
  while it was taken, and the frame the screencast paints again, the same, as a screenshot is taken goes nowhere. A
  timed image the same as one the mask did not send goes to it again, three times at most too
  (`tests/page-view-still.spec.ts`). Every image a view takes itself (on a timer, the lighter one, a still page's) is
  a screenshot through an internal call, which leaves the page's emulation as the test set it, taken apart from every
  change of the page's viewport (**Images apart from viewport changes**, below), and goes at the size
  the view asks: one larger names that size (`PageFrame.fit`), and the mask scales it down in the pass that paints it,
  one decode and one encode with Playwright's `jpeg-js` (40 to 260 ms an image, on the worker's pixel thread); the lighter one
  is scaled before it, as its length is told before the mask. The mask's own screenshot in a frame's place goes within
  both the frame's size and the size the view asks (`size`, `live-mask-viewport.spec.ts`). An image the same as the one
  before goes no further.
- **Images apart from viewport changes** (`page-images.ts`): every image a view or an agent takes
  of a page (the view's own, the mask's in place of a frame, `maskedImage`) goes through
  `pageImage`. Chromium ends a clipped `Page.captureScreenshot`, as every page screenshot of
  Playwright's is, by putting back the device emulation it began with, so a viewport set while
  one is taken is undone in the page while Playwright holds it as set and never sends it again.
  So each context is heard through a listener on its in-process server instrumentation
  (`hearResizes`), added as the fixtures instrument the context in a worker with a run connection
  or a live view key, else at the first image of one of its pages (a context the fixtures skip,
  or one opened before the key came), with `order: 'last'` so it hears a call
  after the debugger's (Playwright 1.61 and later; an earlier one calls its listeners in the
  order they were added, the debugger's first): a `setViewportSize` about to run waits in
  `onBeforeCall` for the images being taken of its page, and an image of the page waits until
  its `onAfterCall`, 5 s at most each. A call the debugger stops at holds no image, and the
  caller's call keeps its name, frames and promise. A connected browser has no in-process
  server, so nothing is heard there.
- **The lane** (`lane-feed.ts`): the test the worker runs, the page it shows (its `page`
  fixture's once it opens, else the page its latest call or wait landed on, which the
  resource ledger tells as it follows each call (`onTestCallPage`, `laneCalled`), else the
  page the browser opened last that is still open, a `beforeAll`'s included; only a page
  the capture fixtures instrumented shows), and the stop it stands at, whose page shows
  while it stands there. Its views open, and its listeners hear the page change, outside
  the Playwright call that changed it (`outsideCalls`); a frame of a page it left goes to
  no sink again. Every view outside the page is a sink of one live view of the page shown: the
  editor's view of a stop (`view`), its view of the lane (`view-lane`) and the instance's
  live view, each at its own pace (`LatestPacer`), each frame masked once with the masks
  every sink names. That view asks the page for the largest size and quality and the
  highest pace a sink asks, keeps each frame within the smallest size in bytes a sink takes,
  and opens again, once the one before let the page's screencast go, as the page shown or
  what the sinks ask changes. Nothing runs while no sink subscribes.
- **The lane's layers** (`lane-layers.ts`, `@piwitests/core/live-layers`): beside the
  frames, each sink takes the layers its viewers ask, each made only while one asks.
  The run connection's lane view takes them by `layers` (a worker whose `features` list
  `layers`): the call the lane's test is in, from Playwright's in-process instrumentation
  (`followCallLog`'s `listener`), on the page the lane shows, followed again as that page
  changes (`onLanePage`), four a second at most; the page's events, from `run-events.ts`'s
  listeners, which tell them while any sink subscribes (`subscribePageEvents`), each
  sink at twenty a second at most, the rest counted: a console error, an uncaught error, a
  failed request or one answered 400 and more, each request of the page past 5 s without
  its answer (`request-pending`, told every 5 s, then once as it is answered, a stream's as
  its headers come, or fails: the `request` listener follows 200 at most, none while no sink
  asks), the errors and warnings of a response's `X-Piwi-Logs` (`readServerLogs`, which the
  capture fixtures read too, 4 MB at most once gunzipped), and
  each call through an API request context (`tellApiCall`); the page's text (`takeLaneText`):
  where the runner traces the attempt with ARIA snapshots, the latest it wrote of the lane's
  page (the event's `pageId`, the page's `_guid`, by the trace's time), rendered by core's
  `ariaTreeText`, followed once a second as it grows (`followTraceText`), else an ARIA
  snapshot in AI mode, 8 levels deep, through an internal call, only as asked (the request
  `text`, or the layer asked), each sink taking one at a time, once a second at most, the
  asks that came meanwhile taken once (`LaneTexts`); and the test's filmstrip
  (`LaneFilmstrip`), from
  the lane view's own frames, masked as each one it sends is: while the lane view is on,
  300 ms after each call of the test the runner names ended, outside the fixtures' setup
  and teardown (`fixtureCall`; both looked up, by the step's id in the runner's `_stepMap`,
  only while the lane view is on), the view's latest frame (`LaneSubscription.latest`), held
  until it is scaled down within 320 by 200 at quality 60 with `jpeg-js` (`thumbnailOf`;
  without it, a frame of 128 KB at most as it is), one every 500 ms at most, six frames
  waiting at most; kept for the test alone (40 images and 1 MB at most, the oldest let go,
  all of them as the next test begins), sent eight a second at most, each image's title
  through `shownTitle` as it is sent (`shownThumb`), all of it again to a
  viewer that comes later (`view-lane` asked on again, which sends the latest call log and
  takes the text again too; `layers` asking the same layers again sends nothing), those of
  a test no longer sent once the next one began. The trace's screencast images are never
  read: they show the page unmasked. The text is masked by core's `maskAriaSnapshot` with
  the sink's masks and the attempt's secrets: the values the secret fields of every page of
  the lane page's context held at each read of the attempt (`readFieldSecrets`, through
  internal calls), and each text a call typed (`onTyped`, `trackCalls`) into a field its
  locator names a secret or with no locator (the keyboard's, an element handle's), kept in
  memory for the attempt alone, 256 and 64 at most; its credentials hidden, then cut by
  core's `cutLaneText`. A mask it cannot find (`ariaMaskProblem`) sends no text, nor does a
  page whose fields could not all be read (a frame that failed, one past 32), saying why.
  The trace is read from where the last read stopped (`TraceTail`), every line but its ARIA
  snapshots passed over unparsed, the files it names only under its folder
  (`<outputDir>/.playwright-artifacts-<workerIndex>/traces/<testId>[-retry<k>]…`, its own
  and the newest `-recording<N>` by number, 8 at most). The
  instance's live view takes the same layers as its full views ask them (`view`'s
  `layers`), its filmstrip from its own frames by the same `LaneFilmstrip` (`live-view.ts`).
- At a headed stop, that view paints the pause bar over in each frame, for every sink, as
  the image of the stop leaves it out (`page-view.ts`): `pauseHere` tells the page's views
  as it draws the bar and once it is down (`pauseBarShows`). The mask hands the view each
  frame it lets go, in CSS pixels, and the bar's bottom edge and the viewport's size are
  read through an internal call as soon as the bar is drawn, and again for a view that
  began after that read, for a frame that names another viewport than the read was made for
  (the bar wraps onto a second row on a narrower one), and after a read without a band. A
  read waits for an image of the page being taken without the bar (`withoutPauseBar`, the
  stop's image and the agent's), which its own timeout bounds, and is made again when one
  began meanwhile; else a bar laid out nowhere in the viewport (a `body` with a transform,
  scrolled down) reads as such, and no band is painted or kept from presses. A frame waits
  for such an image to be taken, then a second at most for the read; a frame whose read
  did not answer by then, or at all, and one the page painted before the bar came down,
  keep the last read that found the bar laid out, and go as they are when none did. A read
  made once is kept while the viewport keeps its size: a bar the page moves (a `body` with
  a transform, scrolled) keeps its band until the next read. The band from the
  viewport's top to that edge is painted gray across the frame with the `jpeg-js` of
  `live-mask.ts`, in the same pass as the secret fields' masks, outside their rest, at the
  lighter quality when too long at the view's, on the worker's thread. A frame the page
  painted after the bar came down goes as it is (one that names no time, before Playwright
  1.61, once the bar has been down a second; Firefox's screencast dates a frame as it
  arrives, so one it took just before can go unpainted), and so does every frame with no
  `jpeg-js`. A painted frame holds the next one back as
  long again as its decoding, painting and encoding took. An image of the page taken in
  place of a frame names the viewport as the screencast does, the page's own
  (`page.viewportSize()`), else, for a page without one, the image's size at CSS scale,
  which Playwright gives in no other pixels.
- `view-lane`, to a worker whose `run-attach` lists it in `features` (`takes` holds 16
  entries at most), shows the lane until it is turned off or the connection closes, through
  the worker's tests and stops: each frame goes as `lane-frame` with the test it shows and
  the stop the worker stands at (none while it runs), and none goes between two tests. At a
  stop the lane view shows, `input` and the actions in the page take it as that stop's view.
- `bytes`, to a worker whose `run-attach` lists it in `features`, says the service reads
  images as run records: each `frame` and `lane-frame` then goes as the JPEG's bytes behind
  a JSON header (`encodeRunRecord`, `tellFrame`), else as a line, in base64.
- `pins`, to a worker whose `run-attach` lists `pages` in `features`, while its lane view is
  on: the pages its viewers pin, each shown by a sink of its own (`LaneSink.pin`) whose
  frames go as `lane-frame` with `page` and `pinned`. It also asks for `lane-pages`: the
  lane's open pages (`lanePages`, ids by `lanePageId`), sent as they open, close, navigate or
  the lane shows another. The lane feed opens one view per page a sink asks for, so a page
  pinned and shown is filmed once.
- `pace`, to a worker whose `run-attach` lists it in `features`, while its lane view is on:
  the most frames a second and the largest size the lane view's viewers ask, and each pinned
  page's (`applyPace`). Each sink takes them (`paced`) and is asked again (`asked()`), the
  lane feed opening a page's view again when what its sinks ask together changed. Until it
  hears one, and for a pinned page it names none for, a sink goes at a stop's own view's pace
  (`DEFAULT_LANE_PACE`).
- The editor's sinks take a sharper image of a page that stood still (`stillQuality`,
  `STILL_QUALITY` 90): once a frame the page painted went and none came for 300 ms, the page
  view takes one screenshot, a second apart at most, scaled down to the view's size at that
  quality when larger, through `screen` as any frame (`PageFrame.still`). A sink that does
  not ask for one (the team instance's) gets none.
- `input` plays a viewer's mouse, wheel, key and text events (`@piwitests/core/run-view`:
  Playwright's key names alone, nothing evaluated) with `page.mouse` and `page.keyboard`
  through internal calls: trusted input that reaches whatever is at the point, Piwi's
  overlays included (the picker, the recorder). Only while that stop's view, or the lane
  view showing it, is watched,
  200 events a second at most, and what it holds down is let go before the test goes on.
  No press reaches the pause bar the view paints over: a press or a click on its band, read
  as each is played (`laneBarBand`), is not played, and the answer says how many were not
  played. A release, of a button or a key, always plays, and may reach the bar, where it
  activates nothing: the bar's buttons answer a click alone, which needs its press on the
  same button, and the bar listens to key presses alone. A key's press plays while no
  bar shows, or once the draw of the bar that shows is held inert by the message's token
  (`keyMayPlay`: the bar's `inert`, and its `__piwiKeyHolds`), each draw the message meets
  held once, one drawn again after a navigation included, so Tab passes it by, no key
  presses its buttons, and Escape, which an inert bar leaves to the page, closes the page's
  own dialog and resumes nothing. A draw the page did not answer the hold for within 10
  seconds takes none of the message's presses. The message lets go of its own hold as it
  ends while its stop holds; once the stop ended, it sends neither. An agent's action holds
  the bar inert by its own token the same way, and lets go as it ends (`actOnRef`).
- `assist` (a `request`, with the running test's id and `on`) lets one person's input reach
  the page of a lane while its test runs, with no stop: only while the lane view is on and
  no stop holds, the test the request names still the running one. Its `assist-input`
  plays on the lane's page as `input` does, at the same rate, none while a stop holds, and
  what it holds down is let go as Assist ends: off or the test's end; none plays once the
  lane view is off. The attempt is
  then assisted (`attemptAssisted`): the capture fixtures add the `piwi-assisted`
  annotation as the test ends, and the reporter adds it to the test's later attempts too.
- At a stop no bar shows, Pick a locator, Record, Assert and Assert a region run in
  the page while its view is watched (`viewHere` in `pause-at.ts`), driven through that
  input. They end with the view or the stop, leaving nothing of theirs in the page (the
  picker's choice list included, `__piwiChoiceCleanup`).
- `pick-at` (`pick-at.ts`) reads the page's ARIA snapshot in AI mode with its boxes, and
  takes, of the elements under a point, the innermost that is or holds the element a click
  there lands on: the page's hit test in paint order (`elementsFromPoint`, into open shadow
  roots), so a dialog, a fixed banner or a sticky header over another element is the one
  taken. Piwi's overlays are left out (each root an `__piwi` id or a `piwi-…-host`), an
  iframe refused. It ranks it as the bar's pick does, with `locator.normalize()`'s locator
  among the candidates,
  and posts the first that finds it alone to `PIWI_EDITOR_SEND` (each ref read through
  `locatorOfRef`; the snapshot's boxes feature-checked, refused before Playwright 1.60).
  An image of a stopped page names
  its viewport (`width`, `height`), the CSS pixels a point is in.
- For an agent (the editor's MCP server), at the stop held alone, one request after the
  other, 10 seconds at most each, an `act` the page takes longer over answered `late`
  and again once it was played (`agent-page.ts`): `snapshot` reads the page's ARIA
  snapshot in AI mode to a depth (`page.ariaSnapshot({ mode: 'ai', depth })`), its
  credentials hidden by `hideSecretsInText` and each secret field's value written as
  `<hidden>` (`withoutFieldSecrets`: an AI snapshot shows a field's value, quoted when
  YAML needs it), with an image whose secret fields are painted over in the image when
  asked, in each frame, as the live view's are, over the boxes Playwright measures
  through its protocol too, which no script of the page changes (`maskedImage` in
  `live-mask.ts`), so the test's own highlights stay in the page; none of a page zoomed
  in, whose image shows its fields larger than they read;
  a secret field is a password field or one whose `autocomplete` names a password, a
  one-time code or a card's number or security code (`SECRET_FIELDS`, from
  `SECRET_AUTOCOMPLETE`); `ref-locator` ranks the element a
  ref names (`locatorOfRef`: `page.getByRef`, else the `aria-ref=` selector it wraps) as
  Pick does, with the project's `testIdAttribute`,
  each candidate checked to find it alone, and reads its text (its `textContent` with
  whitespace collapsed, as a text assertion compares it, 1,000 characters at most and
  `textCut` past them), value (none of a secret field, `el.matches(SECRET_FIELDS)`) and
  checked state, each text's credentials hidden before it is cut; `act` plays a click, a fill, a key press, a check or a select
  on it with Playwright's own action (trusted input, 5 seconds at most), after ranking it
  for the step it makes. Each runs as an internal call, never a step of the test.
- `events` (`run-events.ts`): while the editor asked and a test runs, each call of the
  test as it ends, through Playwright's `_instrumentation` (feature-checked; it never
  hears an internal call), with its place in the user's code, and each page's navigation,
  console error or warning, uncaught error and failed request (a failure, or a status of
  400 or more), at most 50 a second, the others counted (`dropped`), their texts' and
  URLs' credentials hidden.
- `positions` (in `features`): while the editor asks, the worker says where each call of the running test begins
  in the user's code, `POSITIONS_PER_SECOND` at most, from the same listener. Its title is the runner's step's, as a
  live view's call log names the call (`Click getByRole('link', { name: 'Cart' })`, `callTitle`), told once the
  runner's own listener has named the step, through `hideTypedText`, `hideSecretsInText` and the attempt's known
  secrets (`tests/run-channel-positions.spec.ts`).
- `bind` shares the stopped context's browser with Playwright's own tools
  (`browser.bind('piwi-<ref>-w<worker>', { workspaceDir })`, feature-checked), until the
  test ends (`unbind` on `test-end`), or stops sharing it.
- The view stops before the stop's `running`, as its page closes and as the connection
  does: no frame of a stop goes once it began to end. A frame carries whatever the page
  shows: it goes to the editor service alone, which sends it to the paired, authenticated
  viewers that asked for it.
- One stop shows at a time in a worker. A stop that waits for its turn is decided again
  when its turn comes. It goes on without showing, and the editor never hears of it,
  when the test ended meanwhile (as on Finish), when its page or context began to close,
  or when it is a breakpoint's stop and that breakpoint was removed or the stop before
  was answered with Finish. The Step, Pause or Run to a line it would have used then
  applies to the next stop.
- Closing a context, directly or through its browser, first lets the call its debugger
  holds go on, since the close does not.
- **A held failure** (`holdFailure` in `capture-fixtures.ts`). A test that fails while
  the connection is open to an editor that shows a held failure (`editorShows`: the
  editor answered the `run-attach`'s `holds` with `attached` naming `failure`; one that
  predates it says nothing, and no failure is held) holds its page once the test
  function, its hooks and the fixtures built on `page` are done (Piwi's `page` fixture,
  after `use(page)`; a page the test left open, at the capture fixture's teardown). Not
  an expected failure, never under CI nor Playwright's own debugger, never from a close
  while the test runs. Its evidence is read first and kept as it was (`frozenAt`: no
  request, console entry or dialog of the hold is recorded, and its context's code reach
  ends; Playwright's own trace and video record the hold too), and the test timeout is
  held while the stop shows.
- **The host's name.** `attached` also says what the service calls itself when it is not
  the editor (`host`: the desktop app, whose server is the hub of the runs its shell
  starts). The worker's lines name it then (`runHost`): `Resume in the desktop app`, `The
  connection to the desktop app closed`, and a pick that could not be sent; else they
  name the editor.
- It is a stop with the reason `failure` at the failing line (where the error's stack
  enters the test's code, else the failing locator's, else the call a test timeout cut
  short, the runner's step in progress, else the test's declaration). It names its error
  to the editor (`error`, `failureError`: the failing error's lines up to a blank one or
  its call log, four at most, without ANSI codes nor the `Error: ` the runner writes
  before a plain error's message), its title and error with the credentials of the URLs
  they name hidden (`hideSecretsInText`). The bar says `Failed at …` with Resume, Pick a
  locator (which replaces the failing locator, and is folded into its snapshot) and
  Record. Any answer lets the test end as it failed, and the editor service lets
  one go at once in a run nobody watches.
- **The run's own connection** (`internal/streaming/run-hub-link.ts`), open from `onBegin` to `onEnd` beside the
  workers': it tells the hub how many tests the run has, each that ended for good, the run's page on the instance
  once known (`tests/run-hub-page.spec.ts`), how many were ended at a stop, how the run ended and its first failure,
  through `hideSecretsInText` (`tests/run-hub-link.spec.ts`).
- `waiting` says the call a Pause waits in, and `give-up` (in `features`) ends the test there as asked: the call is
  given up through its `signal` where it carries one, else the attempt is skipped at its next locator call
  (`tests/run-channel-give-up.spec.ts`).
- `front` (in `features`) brings a stop's window to the front, at a stop its pause bar shows, as asked:
  `page.bringToFront` through `internalCall` (`tests/run-channel-code.spec.ts`).
- `trace` (in `features`) answers the hub, and the hub alone, with the path of the running attempt's own trace file,
  or why there is none, from the runner's `_tracing.traceOptions()` (feature-checked: `runnerTraces`,
  `attemptTraceFile`, `tests/run-channel-trace.spec.ts`).
- **Its other tests.** `tests/run-channel-view.spec.ts` and `tests/run-channel-lane.spec.ts` drive the views, their
  masks and their input, `tests/page-view-bar.spec.ts` the pause bar under a view, `tests/run-channel-layers.spec.ts`
  and `tests/run-channel-filmstrip.spec.ts` the lane's layers, and `tests/run-channel-agent.spec.ts` an agent's
  requests.
- While each test runs, the capture fixtures take `PIWI_RUN_CHANNEL` and
  `PIWI_EDITOR_SEND` out of the worker's `process.env` (`hideRunChannel`), whether a run
  connection is open or not, so a process the test starts does not connect to the run
  and does not get the pairing's token. Picks still go to the pairing
  (`editorSendAddress`). Both are put back after the test, since Playwright passes a
  worker's environment changes to the projects that depend on its project.
  `PIWI_RECORD_CHANNEL` stays, for **Record**.

**The instance's live view** (`internal/capture/live-view.ts`, with `PIWI_LIVE_VIEW`)

- The global setup's `/setup` of any run asks for a live view key (`liveView: true`); the
  instance gives one for a project with the live view on, for that run alone, and the setup
  file keeps it. In `onBegin` the reporter names it in `PIWI_LIVE_VIEW`
  (`<instance>/api/test-runs/<id>/live-view#<key>`, `@piwitests/core/live-view`), which
  Playwright hands the workers it starts after: a CI run (`detectCi`, which the run's origin
  reads too) says so in its `Live view on for the specs that use Piwi's fixtures` line, and
  names the first spec file whose test made Playwright calls without the capture fixtures
  (`noteUncaptured`: no `piwiCapture` step, so its worker holds no live view stream); a run
  outside CI that a run channel follows says so in its `Live view ready` line. A run with no
  key names why, outside CI in `PIWI_LIVE_VIEW` (`none:no-instance`, `none:streaming-off`,
  `none:unregistered` when the global setup did not register the run, `none:setup-failed` when the
  instance did not take its registration, which the setup file then holds with the error,
  `none:off`, and `none:local` for the desktop app, which gives none:
  `liveView.refused: 'local'`), in CI in its log (`ciLiveViewNote`, the setup's error
  included); a run the reporter registers itself, without the global setup, has none. A run
  of `merge-reports` says nothing of the live view.
- In a CI run, each worker opens an event stream to that URL in the `piwiResources` worker
  fixture, without waiting for it, and keeps it until the worker ends. It names its shard,
  its worker index and its lane (`slot`, Playwright's `parallelIndex`, which a worker
  started again after a failure keeps), and says how each test a viewer watched in full ended (`ended`,
  with `outcome`: its title, status as its row says it, and time), after its last frame. Outside CI, it holds
  the key and opens nothing until the run channel says `share` with `on: true` (**Share
  live**, `shareLiveView`), and closes the stream as it says `on: false`, posting `unshared`
  first so each viewer hears why; the run channel hears how it stands (`liveViewState`:
  `live`) after its attach and as that changes, and a sharing that connection asked for
  stops as it closes. Nothing goes to the instance while the run is not shared, its stops
  included. The stream never keeps the worker alive; a failed one is opened again after 1,
  2, 4, 8 and 16 seconds (a 409 while the run is interrupted included), counted afresh
  once a stream stays open 30 s. Past them, a CI run's worker opens it again every 30 to
  60 seconds while it lasts, and says once in the run's log that its view is lost
  (`Worker 2: live view lost: <cause>`) and once that it is back; outside CI, the sharing
  stops, saying what the instance last answered, until the run is shared again. A 401 (an
  instance started again that does not take the key) or a 404 (the project's live view
  off) skips the quick retries: the instance may take the key back. A 403 or 410 gives the
  key up at once, for the worker's life, the run channel hearing why, and so does a post
  refused as the instance is read-only (409 naming `READ_ONLY`, `@piwitests/core/refusal`). A stream replaced by
  another (shared again at once) or closed for good is done with: nothing is tried again
  for it.
- The same fixture takes `PIWI_LIVE_VIEW` out of the worker's `process.env` until its
  teardown, so no process the worker's fixtures, hooks or tests start gets the key. A
  listener put before Playwright's own on the worker's IPC puts it back for the
  `__stop__` message alone, as Playwright compares the environment with the one the
  worker started with and hands what changed to the projects that depend on its own,
  and takes it out again on the next tick.
- On it the instance says how many people watch the worker (`viewers`), and what they ask of its
  images (`view`: the largest size one of them shows it at, within 1280 by 800, four frames a
  second for a full view or one for tiles alone, and whether one shows it in full, `full`, true
  from an instance that does not say it), and asks for the latest frame and call log again as a
  watch that showed it as a tile shows it in full (`resend`). While anyone watches,
  the page the lane shows for the test goes out as its screencast, the view's call log,
  text and Inspect moving with it as it changes (`onLanePage`) (the lane's one view, `lane-feed.ts`, which
  the editor's views share, its subscription told as `view` changes, `asked`), through internal calls:
  at the size `view` asks at quality 50, else at most 640 by 400 from an instance that never says it, unless the
  test's trace or video came first (their size and quality, 800 wide at 90), or an editor's
  view of the run is on too (the largest size and quality the views ask, 1280 by 800 at 60,
  and the stop's page while the worker stands at one), four frames a
  second and about 256 KB a second (a heavier frame holds the next one back longer, before it
  is masked), a frame over 192 KB replaced by an image at quality 30. A frame goes as one live message (its
  JPEG's bytes behind a JSON header, `LIVE_FRAME_TYPE`) to an instance that says `view`, in base64 inside
  JSON to an older one. One post is in flight at a time,
  the latest frame alone waiting; each frame carries the call the runner's steps say the
  test is on (`callInProgress`, its title through `hideSecretsInText`), the test's
  title and when its page looked so (`at`), a headed stop's pause bar painted over as in the
  editor's view. Nobody watching, no screencast runs and no frame goes.
- To an instance whose `view` says `pins` (the run page's tabs), while a viewer shows the worker in full, the
  worker posts the lane's open pages as they change (`pages`, `describeLanePages`: each page's id, its address with
  its credentials hidden, its viewport, and whether the lane shows it), and each page `pins` names goes out as a view
  of its own beside the lane's (`pin` of its sink, the same size, pace and masks), each frame naming it (`page`). A
  page pinned no more, closed, or a full view gone closes its view (`applyPins`); an instance that says no `pins` hears
  no pages (`tests/live-view-pinned-pages.spec.ts`).
- While a viewer shows the worker in full (`full`), the worker also follows the call its test is in
  (`live-call-log.ts`). In a run Piwi may pause (outside CI, or `mayPause`: with `PIWI_PAUSE_AT`, `PWDEBUG` or
  `--debug`), from Playwright's in-process instrumentation: a listener added to the context's server
  object (`context._connection.toImpl(context).instrumentation`, each member checked first) with
  that context as its scope, hearing each call begin (`onBeforeCall`, its selector in its params),
  log (`onCallLog`, the `api` log alone), act at its point (`onBeforeInputAction`) and end
  (`onAfterCall`), Playwright 1.63's progress argument or an earlier one's metadata, synchronously,
  pausing nothing, removed as the context closes, each hook's body in a `try` so none throws into
  the call; what it hears is kept as heard, and hidden as a view is told it (`settle`): the title,
  the runner's step for the call's id (`layersTitleOf`), the log's lines and the error. In a worker
  with a run connection, or a live view key outside CI, the listener
  is added to each context as the capture fixtures instrument it (`listenCalls`), so a view that
  comes while a call waits shows that call at once; elsewhere, as the first view follows it. A browser the worker connected to has no in-process server: the call alone is
  followed there, from the worker's instrumentation, without its log. In a CI run nothing may
  pause, it listens to the context's call stream, then turns it on
  (`context.debugger._enable()` through `internalCall`, each member checked first), which
  tells the calls running then with their log so far. Once on, the stream stays on and moves
  where the debugger stops an action, so the context's calls are followed from then until it
  goes, and a viewer who comes later gets the call shown at once, never one that ended before
  its test began (a context shared by tests). It posts a `call-log`, with
  the test's title, as the call shown changes, `LIVE_CALL_LOGS_PER_SECOND` at most and one in
  flight, again after a 429 and never after a 400: the running call told last (else the one
  that ended last), its status, its log folded by `compressCallLog`, its action point and its
  error's first line, each text through `hideTypedText` or `hideSecretsInLog`, then
  `hideSecretsInText`, before it is cut (`cutText`), and, as each view is told, through `hideKnownValues` with the
  values the attempt knows are secrets then (`knownSecrets`, passed in as `FollowOptions.secrets`; values of 8
  characters or more, as `withoutFieldSecrets` hides them, and a start of one, 4 characters or more, before a cut
  mark: the end of a text `cutText` cut, or Playwright's own `…` in an element's preview). A listener on the worker's
  Playwright instrumentation (`trackCalls`, added by `piwiResources` when the live view can open), which never
  hears an internal call, gives each call's start and selector, matched to the stream by
  the id the runner gives the call. While the call shown has waited a second, and while the
  watched page is its context's only one, an internal `evaluateAll` reads, once a second, the
  elements its selector matches: how many, the first one's box (none for a selector into a
  frame) and whether it is enabled. A call on a frame's own object (`page.frame(…)`) has a
  selector of that frame: the read finds nothing then (the call's log says it found its
  element, so the read is dropped) or another element of the main frame.
- While its full views ask for layers (`view`'s `layers`, `applyLayers`), the worker posts
  them as the lane view does (`lane-layers.ts`): the page's events (`page-event`, eight posts in
  flight at most, the others going nowhere), its text
  (`text`, as the trace writes it, and taken as the instance asks, `text`, or as the layer is
  asked anew, one take and post at a time, once a second at most, masked with the project's
  masks too, none of a view, test or masks that changed while it was taken), and its test's
  filmstrip (`thumb`, a live message whose data is the JPEG): while anyone watches, the
  view's own masked frames as the run channel's lane view takes them (`LaneFilmstrip`,
  above), forgotten as the next test begins and as the project's masks change, posted
  eight a second at most, one in flight, 40 waiting at most, all of it again on `resend`
  and as the layer is asked anew.
- While a full view has Inspect open (`view`'s `inspect`), `live-inspect.ts` posts the DOM
  snapshots of the view's page (`snapshot`) and the resources they name (`resource`), as
  `@piwitests/core/live-inspect` frames them. Where the runner traces the attempt, it reads the
  runner's growing files with `lane-layers.ts`' `TraceTail` (`attemptFiles`: each `.trace`
  and its `.network`), from their start as Inspect opens; where it does not, it starts a live
  trace of its own (`context.tracing.start({ name: 'piwi-inspect-…', snapshots: true, live:
  true })` through `internalCall`, in the tracing's `_tracesDir`), listing the folder's
  `resources/` first. As Inspect closes, it stops the trace unsaved, deletes its `.trace`,
  `.network` and `.stacks`, and each file of `resources/` that appeared since and that no
  other `.trace` or `.network` file of the folder names (none when one cannot be read), taking
  each out of the context's server tracing's `_allResources` (through
  `context._connection.toImpl`, feature-checked) so a later trace of the context writes it
  again; where that set cannot be reached, it deletes them as the context closes. Playwright's
  snapshot script, which the trace added to the context, stays in its later documents.
  `instrumentContext` hands the test `context.tracing` behind a proxy (`guardTracing`) whose
  `start`, `startChunk`, `stop` and `stopChunk` wait for Piwi's trace (registered before its
  start goes) to start, stop it, and go once it stopped; from the test's `start` to its
  `stop`, Piwi starts none, and an Inspect whose trace the test took says why to its viewers.
- `TraceTail.read()` returns a file's new lines in order, each line longer than its bound a
  gap in its place (`TraceGap`, its head), so Inspect numbers each snapshot of the watched page
  in its frame as Playwright does. It keeps each frame's chain since its full snapshot for the
  labels a later one's references name, and queues the page's snapshots since its main
  frame's last full one; it posts none until its reads caught up with the trace. As Inspect
  opens, the queue holds 16 MB at most: past them, the oldest snapshot after a frame's full
  one goes, never a full one, and with full ones alone, the oldest one's frame sends none of
  its chain. Later, a snapshot past the 16 MB waiting stops its frame's chain until its next
  full snapshot. Each goes `SNAPSHOTS_PER_SECOND` at most, one post in flight, after one wait
  (a second at most) for the bytes the frames and its own posts took (`LiveByteBudget`), its
  bytes then spacing the frames after it, a second at most. It goes through
  `hideFrameSnapshotSecrets` with `attemptSecrets` (read from the pages once a second at most;
  `knownSecrets` once the page closed); a snapshot whose page's secret fields could not be
  read, that cannot be read whole, or past 4 MB does not go, and stops its frame's chain until
  its next full snapshot, the viewers told why for the main frame. Its title is the runner's
  step's, through `shownTitle` with the same secrets. Before it, each resource it and its stylesheets name that the `.network` file
  recorded with a content type `inspectResourceType` allows (a stylesheet, a font or an image: never a script, a
  document or an SVG), read from the trace folder's
  `resources/` (a regular file, 2 MB at most), its bytes of that kind
  (`isInspectResourceBytes`), once per run; the header names each by its address hidden as
  the snapshot's are (`hideResourceUrl`). A project with masks (or masks this reporter cannot
  read), or a runner's trace without DOM snapshots (`snapshots` off, or without `dom` in
  1.64's object form), gets a `snapshot` that says why instead. When the instance takes them
  too (`view`'s `trace`), the same reads queue every line of each file as
  `@piwitests/core/live-trace` lets it go (`trace-lines`): a DOM snapshot without its page, no
  screencast frame, ARIA snapshot or screenshot, every string hidden with the attempt's
  secrets the snapshots use, what its secret fields held and what its calls typed (the typed
  text, a credential's header or cookie and every cookie's value going as `<hidden>`), a
  file's lines in order and the files in turn, 1 MB a message, one in flight, 16 MB an
  attempt at most, in a stream of this Inspect's that the instance starts over on. A message
  not answered goes again, a full instance is asked again 5 s later, and a refusal stops the
  lines, saying why; the instance builds the trace view of the running test from them.
- A page has one screencast client of its own. In a worker that can open a view (a run
  connection or a live view connection), `instrumentPage` hands the test `page.screencast`
  behind a proxy (`guardScreencast`): the test's `start` or `stop` first ends the client a
  view holds, and that view goes on with an image of the page every second, its caret as
  the page shows it, as does any later view of that page. Each image is taken apart from
  every change of the page's viewport, through the listener a worker with a live view key
  adds to each context (**Images apart from viewport changes**, under the run connection).
- The view stops as nobody watches, as the test ends (the worker posts `ended`, to a full view) and as its
  page closes; a viewer that joins gets the latest frame again, and one that joins while no
  test runs (a `beforeAll`, between tests) hears why no image shows. Each stop the
  fixtures show (`showStop`, at the bar or for the editor) is posted as it starts and ends
  (`stop`), with the test's title and the call's through `hideSecretsInText`, whoever
  watches, and the stop held is posted again on each stream the worker opens, so a run
  shared during a stop shows it.
- **A failing CI test held for its controllers.** A CI worker names `features=hold,pause` on its
  stream (`LIVE_HOLD_FEATURE`), and hears how long its project holds a failing test (`hold`,
  in ms, null while the setting is off) and whether a person who may control the run shows
  it in full (`view`'s `controller`). A test that fails while both stand, a test running and
  the stream open (`liveViewMayHold`), is held by `holdFailure` as an interactive run's
  failure is, in the `page` fixture's teardown, or, for a test that failed on a page of its
  own, in `piwiCapture`'s before its view ends: its evidence read, the test timeout held
  (`withTestTimeoutHeld`), no pause bar shown, its stop posted as `held` with its end
  (`until`), and the run's log saying until when (UTC). The hold (`liveViewHold`) ends at
  its length, at **Let it go** (`let-go`, taken on the worker's own stream open now, and only
  while `hold` is set), as the instance says no controller shows the worker in full or
  nobody watches, as `hold` turns null (which the instance also says before it closes the
  stream of a run whose live view ends), as the stream that opens again is answered 404 or
  409, and as the stream is refused for good or the worker ends; a stream that drops and
  opens again keeps it. A new `hold` length applies to the hold that runs, its stop posted
  again with its new `until`. The test then tears down as it would have, its result
  unchanged (`tests/live-view-hold.spec.ts`, `tests/live-view-hold-worker.spec.ts`).
- **A CI test paused for its controllers.** The worker names `features=hold,pause`, and hears
  beside `hold` whether its project lets its controllers pause a CI test (`pause: true`);
  while it does, its call log comes from the instrumentation (`liveViewMayPause`, as a run a
  person may pause), and its contexts are listened to as they open. A **Pause** on its own
  stream, while a controller watches it in full and a test runs, reaches the capture fixtures
  (`onLiveViewPause`), which make the attempt's `PauseState` (`livePause`) and arm its
  contexts as a local run's Pause does: the next stop of reason `pause` waits in `showStop`
  for its controllers (`liveViewPause`, the hold's length), with no bar, its timeout held,
  posted as a `pause` stop with its end (`until`). The worker says on its stream that it
  took a Pause, or dropped it and why (`pause-asked`). **Resume** goes on; **End the test**
  (`endFromPiwi`) fails the test at once with who ended it (`Ended from Piwi by Ana`), as a
  timeout does: the runner's wait on the test function or a `beforeEach` hook is given up
  (`_failWithError`, `_timeoutManager`, feature-checked), and the stopped call stays held by
  its context's debugger until the context closes, its pages closed first, so it fails and
  never runs, nor does anything after it; on a runner of another shape the test fails at its
  next locator call or as its function ends. The pause ends at any of a hold's ends too. A
  Pause no call took is dropped at them, at a Resume and as the test's function ends, its
  failure then held as any other; and a test whose page was followed through Playwright's
  call stream (`followsCallStream`: the setting turned on mid-run) takes none, since its
  debugger would stop past the call's wait (`tests/live-view-pause.spec.ts`,
  `tests/live-view-pause-end.spec.ts`, `tests/live-view-pause-worker.spec.ts`).
- **Each frame is masked before it goes** (`live-mask.ts`): the page's secret fields (`SECRET_FIELD_SELECTOR`) and the
  project's `masks` are read through `internalCall` before and after the frame and painted over with the `jpeg-js` of
  `playwright-core/lib/utilsBundle`, feature-checked, on a thread of the worker process (`pixel-thread.ts`, started on
  the first image to paint or scale, held only while it has one, its code `pixelKit`'s, which the calling thread runs
  where the thread cannot start), not the test's: a 1000×640 image holds the test's thread 7 ms from there, 236 ms
  painted on it. The thread starts with no environment and no Node options of the worker's (`threadOptions`), so a
  suite's preloads run once; it stops after 30 s without a job and when a job takes 10 s, and is started again after
  a failure, three times in all. An
  image that shows a masked element goes 200 ms after the one before at least, or twice its paint's time when that is
  longer (`tests/pixel-thread.spec.ts`, `tests/live-view-mask.spec.ts`). Without it, a frame that shows one does not go, nor does one of
  a page zoomed in, nor a screenshot of another viewport than the reads measured: after `MAX_MISMATCHED_SHOTS` of
  those since an image last went, the viewers hear that the page's viewport is not the one Playwright set, until an image goes again
  (`tests/live-mask-viewport.spec.ts`).
- **Its tests.** `tests/live-view.spec.ts`, `tests/live-view-share.spec.ts` and `tests/live-view-worker.spec.ts` drive
  the stream, who it posts for and when, `tests/live-view-binary.spec.ts` the two frame encodings,
  `tests/live-view-call-log.spec.ts` the call a full view follows, `tests/live-view-layers.spec.ts` its layers,
  `tests/live-view-mask.spec.ts` the masks, `tests/live-view-hold.spec.ts` a failing CI test's hold,
  `tests/live-view-pause.spec.ts` a CI test's pause, and
  `tests/live-view-inspect.spec.ts` and `tests/live-inspect.spec.ts` Inspect (`internal/capture/live-inspect.ts`).

**In the reporter process**

- The run's environment snapshots (`internal/collect/run-environments.ts`): the runner's, read in `onBegin` from `os`,
  `Intl`, `/etc/os-release`, `/.dockerenv` and a closed list of variables (`TZ`, `LANG`, `LC_ALL`, `LC_TIME`, the CI
  image's) (`internal/collect/environment.ts`); each project's browser, from its first `piwi-environment` attachment;
  and each instrumented server, a `GET /__piwi/environment` on each origin whose responses carried an instrumentation
  header, as a test first reaches it, then again as the run's last test ends (before Playwright stops a `webServer`),
  which says whether it restarted.
  The runner's rides on `/start` and `/begin`, all of them on `/finish`, `/submit` and `/upload`.
- The run sampler reads `/proc`, the cgroup filesystem or `ps` on an unref'd timer
  (`internal/collect/process-sampler.ts`).
- While the dashboard says someone watches the run, another unref'd timer posts what the
  sampler and the censuses added since its last post to `/live-resources`, every five
  seconds (`internal/streaming/live-resources.ts`).
- `onBegin` writes `PIWI_RESOURCES_RESULTS` (see below) and, with coverage on,
  `PIWI_COVERAGE_BROWSER` / `PIWI_COVERAGE_SERVER` / `PIWI_COVERAGE_CSS` for the workers.
  With `PIWI_INSPECT_ON_FAIL` or `PIWI_PICK_LOCATOR_ON_FAIL` on outside CI, it also writes
  each test's retry rules to a private file named in `PIWI_TEST_RETRIES`, removed in
  `onEnd`: the failure-time overlay waits for the last attempt those rules give, and a
  worker's `testInfo` holds only its project's.
- For a test that ran without the capture fixtures, `collectResources` reads the source
  files its browser, context and page steps point at, each once per run
  (`sourceLineReader`), for the names each call was made on and assigned to.
- **The run's log** (`internal/support/run-log.ts`). Playwright hands what a worker writes
  while a test runs to that test, as its own output, raw writes to the worker's file
  descriptors included: only the runner's process reaches the run's log alone. The global
  setup, which runs there, names a private file in `PIWI_RUN_LOG` for the workers of a CI
  run whose setup got a live view key; each worker appends its lines to it
  (`printRunLine`), and an unref'd timer prints the whole lines every second as
  `[Piwi Dashboard]` lines, the rest as the process exits, then removes the file.
- **A test's stops, as text** (`internal/support/stop-notes.ts`). Outside CI, `onBegin`
  names a private file in `PIWI_STOP_NOTES`; a worker appends a line as a stop shows
  (`showStop`: its reason, call, place, since when and the time its test stood stopped
  before) and as it ends, and an unref'd timer reads the new lines every 500 ms. The
  reporter sends each as `test-stopped` or `test-resumed` on the run's stream, whoever
  watches: the dashboard's stuck check reads them too.
- **The files a killed run left.** A run killed before its end (`kill -9`, a cancelled CI
  job) leaves its run log or stop notes file behind. Before either is named, the run
  removes the files of its prefix that this user owns and that have not changed for a day
  (`sweepStalePrivateFiles`, `internal/support/private-file.ts`), never through a link. A
  run marks its own file as in use at each read (`keepPrivateFileLive`), so a stop held
  longer than a day keeps it.
- **A run started in a terminal** (`internal/config/hub.ts`, `followHub`). With
  no `PIWI_RUN_CHANNEL` and no launcher (`PIWI_ORIGIN`), never under CI, `PWDEBUG`,
  `--debug`, UI mode (`--ui`, `--ui-host`, `--ui-port`) or with `PIWI_EDITOR=off`,
  `onBegin` attaches it to its hub. It is attended when its output goes to a terminal
  or an editor's test runner started it (`startedByTestRunner`: `PW_TEST_REPORTER`
  names a reporter's file, as a JetBrains IDE's Playwright runner does) or with
  `PIWI_EDITOR=on`; otherwise its ref ends in `-unattended`, and its hub holds none of
  its failures and lets a stop nobody asked for go on. `onBegin` reads the editors'
  discovery files (`@piwitests/core/editor-discovery`, `~/.piwi/editors` or
  `PIWI_EDITORS_DIR`) from a folder this user owns that no other user can enter, only
  the files this user owns, of this machine, whose process runs as this user, written
  since the machine started, and (but on Windows, whose pipes tell no owner) whose run
  channel is this user's socket in such a folder, deleting none. It follows the editor one of whose
  workspace folders holds the config's folder or the working directory, real paths
  compared (`editorForRun`: the most specific, then the latest started), and sets
  `PIWI_RUN_CHANNEL` to its run channel, `PIWI_RECORD_CHANNEL` to the same socket,
  `PIWI_EDITOR_SEND` to the pairing its file names, unless the run names its own, and
  `PIWI_RUN_REF` to `terminal-<pid>-<time>` for the workers, which connect as an editor's
  run's do; a run nobody attends follows only an editor whose file says `unattended`, and
  else runs alone. With no editor's workspace holding it, it attaches to the desktop app
  whose linked folder holds it (`readDesktopHub`: the app's process this user's and alive,
  its hub named since the machine started, `hubSince`, its `runChannel` this user's
  socket in a private folder, as an editor's), with `PIWI_EDITOR_SEND` set to the app's
  `send`. One `[Piwi Dashboard]` line names the hub, whether the run is
  attended and `PIWI_EDITOR` (`tests/terminal-run.spec.ts`). A worker of a run a test
  runner started says so in its `run-attach` (`runner`).
- With server coverage on, it calls each origin's `/__piwi/coverage/collect` and
  `/__piwi/coverage/run`, and reads the covered files from the checkout for their blob
  ids (`internal/collect/server-coverage.ts`, `test-coverage.ts`).

## The desktop app's discovery file

- **The token is proven first.** The token that `~/.piwi/desktop.json` gives, and the `PIWI_API_KEY` of a run the
  shell starts with `PIWI_DESKTOP_KEY=1`, is sent only after `proveDesktopServer` (`@piwitests/core/desktop-proof`)
  returns `proven` for the address (the proof header decides, whatever the status of `/api/health`). Each request gets
  a proof of its own (requests that start together share one, never one that has arrived), and the request follows no
  redirect. `HttpClient` holds it for the reporter, `ServerStepResolver` for its steps, `cliFetch` for the commands,
  and `piwi mcp`'s `postToHost` for the desktop app's MCP server; any new request that carries the token goes through
  one of them.
- **A copy of the token stays held.** A key equal to the file's token is held to the proof while the file exists,
  whether or not its `pid` is alive (`readDesktopToken`): the app deletes the file only on a clean quit, so a copy of
  the token never goes unproven to whatever holds the port. The URL still comes from the pid-checked file, so an
  ordinary run makes no extra request.
- **The editors' discovery files** (`~/.piwi/editors/<pid>.json`, `@piwitests/core/editor-discovery`) are the editor
  service's: this package reads them for a run started in a terminal (`internal/config/hub.ts`) and for `piwi mcp`,
  from a folder this user alone can enter, and never deletes one.
- **A teammate's ask to watch** comes in the answers of the run's stream (`ask`, `StreamManager.onAsk`, once per ask):
  `RunHubLink.ask` hands it to the hub, and a run with no hub says it in its terminal. The developer's Not now comes
  back from the hub (`ask-answer`, the one line of the hub's the link reads) and goes with the next request of the
  stream (`askAnswer`, a heartbeat at once) until one is answered. `shareLive` (`PIWI_SHARE_LIVE`) has the workers open
  their live view stream from the start outside CI, and a share message's `after` reaches each stream as its `after`
  parameter. `tests/stream-manager.spec.ts`, `tests/live-view-worker.spec.ts`.
- **`piwi mcp`** (`src/cli/mcp.ts`, `McpRouter`) is an agents' MCP server over stdio with no run logic: it forwards
  the run tools of each editor whose file names its agents' server (`agents`) and of the desktop app, `run_list` to
  all of them, `run_start` to the editor whose workspace holds the spec, any other call to the host of its run. An
  editor is a host only while its run channel is a socket of this user's (`stillServing`, as for a terminal's run).
  Each request to the desktop app's `/mcp` follows a proof of its own (`RouterHost.proves`), and the agent's
  `notifications/cancelled` aborts the host's request; `tests/mcp-router.spec.ts`. `serveMcp` ends with the agent's
  standard input, a call under way cancelled at its host after a second, and `--verbose` says on stderr which hosts
  are found and which fail; `tests/mcp-cli.spec.ts`.

## Two processes, two paths

Playwright runs the **reporter** in the main process and **fixtures** in each test
worker. They never share memory: they communicate through `piwi-*` testInfo attachments.

Before `onBegin`, Playwright 1.62 and later call the reporter's `preprocess` with the built suite (unsharded) and the
`TestRun` that reads and changes what runs, which answers only until the call returns. The reporter reads there what
it keeps for the rest of the run: each suite's mode (`testRun.mode`, Playwright 1.65 and later), which
`MetadataCollector.readSuiteModes` keeps by suite, the same objects `onBegin` and `onTestBegin` hand over;
`getSuiteInfo` and the serial files read it, else `_parallelMode` by the same rule.

With `checkBaseUrl`, it then checks the base URLs of the projects the suite holds that the run did not check yet
(`internal/support/base-url-check.ts`): the global setup, which runs before Playwright loads the tests, checks the
top-level projects the run selects (`topLevelProjects`), but those the command line's file filters leave with no test
file for certain (`ruledOutProjects`, over `internal/support/file-filter-projects.ts`: Playwright's own filter readers
from `playwright/lib/util` over a bounded walk of each `testDir`, asked first of the projects whose base URL no project
kept checks already, then of those that share one, for the failure's names and notes, and never while another global
setup runs or the command line reads more than one way), and
`preprocess` the dependency and teardown projects
Playwright prepends to the suite for the projects that hold a test. The global setup checks those too where no Piwi
reporter will (`reporterChecksDependencies`: no Piwi entry with the option on, Playwright's test MCP server, or a
`config.version` below 1.62). It leaves the base URLs it found answering on `globalThis` (the two are separate
bundles), which the run's first `preprocess` takes and clears (`checkedInRun`), so a later run of a long-lived runner
reads none; each Piwi entry checks by its own option, adding what it checked to the run's set, so a base URL is probed
once a run. A base URL that does not answer throws the check's message, which fails the run before any test.
`onBegin` could not: Playwright neither awaits it nor lets an error thrown there stop the run. As for any run that
stops before its tests, Playwright then hands `onBegin` an empty root suite as the run ends, and the run is reported
failed with its run errors.

It changes the run only when asked, with the dashboard's answers, all asked within one 10-second deadline
(`internal/support/test-run-edits.ts`, never a setup or teardown project, which `TestRun` refuses to change):

- **Pass reuse** (`PIWI_PLAN` with `PIWI_PLAN_SKIP`, set by `piwi run --plan` on Playwright 1.62 and later,
  `internal/support/plan-skip.ts`): it reads the plan and skips each reused test with `testRun.skip`, matched by the
  test list line the plan names it with, its reason the run whose pass stands in for it. The reporter keeps their ids
  and leaves them out of everything it counts and sends (`reusedTestIds`), and stamps `metadata.piwiPlan`. A plan it
  cannot read runs every test, and in a shard the whole suite (`skipSharding`): Playwright splits a suite holding
  skipped tests apart from one without, so a shard that skipped nothing would not line up with the others.
- **Balanced shards** (`balanceShards`, `internal/support/shard-split.ts`): it lists the tests in a stable order, each
  with its group (`MetadataCollector.shardGroup`: the tests Playwright keeps in one worker), asks the dashboard for each
  one's shard, and with an answer that covers them all takes sharding from Playwright and excludes the others, a whole
  suite at once. The dashboard stores the split by its listing, so every shard reads the same answer. A shard that
  gets no usable answer lets Playwright split the run, which lines up with the other shards only when they got none
  either.

```
            TEST WORKER                                MAIN PROCESS
  ┌───────────────────────────┐            ┌──────────────────────────────────┐
  │ internal/capture/          │            │ public/reporter.ts (PiwiDashboard │
  │   capture-fixtures.ts      │  piwi-*    │   Reporter) — Playwright hooks     │
  │  • network / web-vitals    │ attach-    │   onBegin/onTestEnd/onEnd          │
  │  • console / aria snapshot │  ments     │     │ collects CollectedTestCase   │
  │  • locator snapshots       │ ─────────► │     ▼                              │
  │    (locator-healing.ts)    │            │ internal/submit/serializer.ts      │
  │  • resource census         │            │   → WireTestCase / run body        │
  │    (resource-ledger.ts)    │            │                                    │
  └───────────────────────────┘            │                                    │
                                           │     ▼                              │
                                           │ internal/submit/run-submitter.ts   │
                                           │   the fallback ladder ▼            │
                                           └──────────────────────────────────┘
```

The resource ledger also writes one file, as the lab modes do: a worker's last
census, taken as its `piwiResources` worker fixture tears down, belongs to no test.
The reporter names a temp file in `PIWI_RESOURCES_RESULTS` in `onBegin`, before
any worker starts; each worker appends that census to it, and `onEnd` reads it
back. `internal/collect/resource-verdicts.ts` stitches every census per worker
into the findings the reporter prints. The machine panel needs no worker: the
run sampler reads the processes under the runner from the reporter's own
process. `internal/collect/resource-wire.ts` projects what the server receives:
each test's cost on its wire test case, and the bounded run report (findings,
the run's profile, each worker's open pages) with the finish or the whole-run
submit.

## The submit/fallback ladder (`internal/submit/run-submitter.ts`)

On `onEnd`, the collected run is handed to `RunSubmitter`, which tries, in order:

1. **streaming `/finish`**: when a streaming session is open (`internal/streaming/`). A `/finish` whose answer may
   have been lost (no answer, a server error) is asked again, twice at most, before the ladder goes on: a repeat the
   dashboard refuses as the run closed (409) or its token spent (403) means the first one finished the run,
2. **the batch upload**: when reports or traces are asked for and the run has a file to attach (a report, a
   trace or an attachment). It goes in parts, as a streamed run's files do: `/upload/results` (the run and its
   results, which the dashboard holds `finalizing`), each test's files to `/case-files` with the token its answer
   carries (`uploadCaseFilesInTurn`, shared with streaming), then each report to `/upload` with `runId`, which
   settles the run (an upload carrying no report does when none went). A part refused as too large is left out
   alone, a test's files sent apart first. Results whose answer may have been lost go again, as `/finish` does,
   under the same delivery key: the dashboard answers a repeat of the run it holds with a new token. A shard, whose
   run settles with its last shard, a dashboard without `/upload/results` (404) and results no answer ever came to
   get one multipart `/upload` carrying everything; when the dashboard answers that upload as a repeat of the run
   it holds from those results, with a token, the files and reports then go as in parts. Results refused as too
   large go on to rung 3,
3. **plain JSON `/submit`**: last resort; an answer that is a repeat of a run held from its results, with a token,
   sends the files and reports as in parts too,
4. **crash recovery**: on total failure, persist the payload to disk for a later run
   (`internal/streaming/crash-recovery.ts`): one owner-only file per run, named by the dashboard and project's key and
   the run's delivery key, so two runs of a project on one machine never write one file. A dashboard and project keep
   at most 20 runs and 100 MB of copies: past either, the oldest go, with a warning naming how many runs were dropped.
   The copies are replayed to their dashboard only, oldest first and one at a time, each deleted once the dashboard
   took its run (or refused it as invalid); the first other failure (read-only, the storage quota, a sign-in refused,
   no answer) keeps it and the copies after it for a later run. The single file an older reporter kept per dashboard
   and project is replayed with them, as the oldest. Two runs that replay one copy at once send it under one delivery
   key, which the dashboard stores once.

The stream itself opens in the background from `onBegin` (`StreamManager.start`): `/begin`
for the run the global setup registered (a 409 sets it aside for a `/start`), else `/start`.
A try that gets no answer, a server error, a 408 or a 429 is asked again after 1, 2, 4…
seconds, 30 at most, for the run's life, the events queued meanwhile within
`maxStreamBufferBytes`, and a stream that opens late says how late, once; any other refusal
gives it up. As the run ends, the drain tries a stream not open yet once more, at once, and
leaves the run to the batch rungs when that fails too.

The ladder, including the stream drain and the remaining file uploads, runs within
the `submitTimeout` budget: when it runs out, `HttpClient.close` fails every request
in flight and every later one, so the ladder falls through to crash recovery. The
file uploads, live ones and their trace checks included, end earlier, at the budget minus
`FINISH_RESERVE_MS` (a minute, or a quarter of a shorter budget), so a streamed run's
`/finish`, or the reports that settle a run uploaded in parts, still go out.

A 401 with no credential configured, or a failed login, stops the ladder at once: no other rung can succeed, so
the run goes to crash recovery. Nothing in the ladder throws out of `onEnd`, since Playwright counts a reporter's
error as a failure of the run. Every rung carries one `deliveryKey` per run, so a dashboard that stored a slow
upload stores the `/submit` that follows it, or the recovery copy, once. A batch rung that follows a stream names the
streamed run with its token (`replacesRun: { runId, streamToken }`), and one whose run the global setup registered
but no stream began names that run with its setup token (`{ runId, setupToken }`, `StreamManager.registeredRun`): the
dashboard cancels the run named while it has not settled, one a `/finish` whose answer was lost holds `finalizing` too,
so the run's results land in one run. A shard names none, since the other shards share its run: a shard's copy
replayed later lands as a run of its own beside the sharded run.

A requested run takes rung 1 alone: its request token starts one streamed run, so it has no `/start` after a
`/begin` 409, no batch upload, no recovery copy and no replay of a saved run, and it finishes with what reached the
instance even when results were lost on the way. A run that does not finish there is reported and dropped.

A run delivered by a later rung than its first choice carries `metadata.ingestHealth.submitFallback`
(`{ path: 'upload' | 'submit', reason }`), and a payload sent from crash recovery carries `{ path: 'recovery' }`
beside the counts of the files its copy left out, so the dashboard can say how the run arrived. A stream the
dashboard ends while it runs (a 409 to its events or its heartbeat, read-only aside: another run with the same run label
started and cancelled it) sends nothing more, and the run skips rung 1 for the batch, with the reason `run-ended`.

The dashboard's storage quota answers with a 409 that names its `errorCode` (`internal/submit/storage-quota.ts`, one
`StorageQuota` a run, the uploader's, shared with the stream and the global setup's setup file), each said once a run and
neither changing the run's exit code:

- **`STORAGE_QUOTA_FILES_REFUSED`** to a test's `/case-files`, or an `/upload` answered with `filesNotKept`: the
  dashboard keeps the results alone. No file goes for the rest of the run (no `/case-files`, no report, no multipart
  rung: a run not delivered yet goes as JSON), and what the reporter did not send is counted, each test and report
  once, as `tracesNotKept`, `attachmentsNotKept` and `reportsNotKept` in the run's `metadata.ingestHealth`: in the
  body of `/finish`, `/submit` or the recovery copy when they follow the refusal, else in the upload that carries no
  report and settles the run (`uploadReportsAndSettle`). The dashboard counts the files it skipped itself.
- **`STORAGE_QUOTA_EXCEEDED`** to a request that creates a run (`/setup`, `/start`, `/upload/results`, `/upload`,
  `/submit`, the replay of a saved run): the dashboard refuses new runs. The stream gives up, the ladder stops with
  no other rung and no recovery copy, the saved runs' copies are kept, and a refusal the global setup heard is
  written to the setup file, so the reporter sends nothing and says nothing more. Two refusals leave the run alone: the replay's
  of a run the global setup registered, which still `/begin`s, and a batch rung's after the run's stream opened,
  where the dashboard keeps what streamed: the ladder stops, said in a line of its own, with the recovery copy saved,
  which a later run sends to replace the streamed run (`replacesRun`).

A dashboard switched read-only refuses every write with a 409 named **`READ_ONLY`** (`refusedAsReadOnly`), from any
route. The run's `HttpClient` keeps the first such answer, and every later write (`postJSON`, `putJSON`,
`postFormData`) fails with it at once, unsent; a GET and a login still go (`HttpClient.readOnly`). It is said once a
run (`internal/submit/read-only.ts`, `sayWhenReadOnly`), by the global setup, which writes it to the setup file for the
reporter (`peekSetupReadOnly`, heeded in `preprocess` and `onBegin`), or by the reporter, and never changes the exit
code. Then the stream stops for good (no event, heartbeat or file, `stopForReadOnly`, the run keeping its id and
token), the ladder stops with no other rung, and the recovery copy is saved, said in a line of its own once written
(`READ_ONLY_COPY_SAVED`): it names the run it replaces (`replacesRun`, the streamed run, else the one the global setup
registered) and keeps the storage quota's counts. The global setup that hears it after `/setup` registered the run
keeps that registration beside the mark (`markSetupReadOnly`). A replay of saved runs refused so keeps them all
beside the run's own copy. A run the dashboard took before (a `/finish` answered, results held) keeps no copy, and
the warning then says the dashboard holds its results and what was left to send was not (`RunSubmitter.resultsHeld`);
a requested run keeps no copy either. A run that hears it says nothing more of it: no live view key goes to the
workers, and a shard split refused so leaves Playwright to split the run without a line.

A 409 without one of these codes (an older dashboard) keeps the meaning it has above.

All HTTP to the dashboard goes through `internal/transport/http-client.ts`, which throws `HttpError`
(carrying `status`, and the dashboard's `errorCode` when its answer names one) so callers branch on `error.status`,
never the message text. A successful answer that is not
JSON fails as well, naming its content type (a sign-in page or a proxy answering in the dashboard's place), and a
batch delivery (`/submit`, `/upload`, the recovery replay) counts only when its answer names the run
(`deliveredRunId`).

## Coverage (`internal/collect/test-coverage.ts`)

A test's `coverage` holds two parts:

- its **browser files**: code reach, and at `coverage.browser: 'functions'` the lines of each function that ran,
  from `piwi-browser-coverage`, with the blob ids the reporter reads from the checkout;
- with `coverage.server` on, the **server coverage** the reporter collects from the backend after the test ends,
  never in the worker.

Timing:

- `onTestEnd` queues the result event of such a test only once its coverage is in, or after 30 seconds; every
  other event keeps its place.
- Collection batches tests per origin (25 tests or 1 second). The run's last test ending sends what is queued at
  once and fetches the run-level coverage, since Playwright stops a `webServer` before `onEnd`.
- `onEnd` waits at most 15 seconds for the tests still collecting, before the ladder above. It sends the
  run-level coverage (`PUT /api/test-runs/:id/coverage`, in chunks) once the ladder returned the run id.

At `coverage.browser: 'functions'` the run-level coverage includes the browser's: per file, the functions any
test ran and every function V8 listed, run or not (`allFunctions`). The workers name each function once, in
`piwi-browser-functions` attachments, as many per test as the capture caps need.

With `coverage.css: 'rules'`, the same per-page capture (`internal/capture/code-reach.ts`) also reads Chromium's
CSS rule usage, at each document's `beforeunload` pause, before each navigation call of the test and at the end. `internal/capture/css-coverage.ts` resolves
each sheet to its file (source map, a Vite dev server's `data-vite-dev-id`, or the served path) and its rules to
line ranges (`@piwitests/core/css-rules`). The matched rules ride `piwi-css-coverage` as browser files' function
ranges, whatever `coverage.browser` is. Every rule of the sheets rides `piwi-css-rules`, added to the run's
`allFunctions` as the browser functions are.

A backend's files whose source checksums (`checksums`) differ from the checkout's lose their line numbers
(`internal/collect/source-checksums.ts`).

Each backend answer names its process (`instance`, also the prefix of its request ids). The run-level coverage
of an origin gets the lines and functions its tests' coverage named added. It is sent with an `incomplete` entry
when another process answers it than the one that gave out the run's first ids (a restart), or when no run-level
answer comes (unreachable).

## Directory layout

```
src/
  index.ts                 public entry (.)            — re-exports the whole public API (incl. fixtures)
  global-setup-module.ts   default createGlobalSetup() — resolved by path at runtime (config-wrapper.ts)
  global-setup-end-module.ts, global-teardown-module.ts
                           mark the end of each of the config's global setups and of its teardown — resolved the same way
  types.ts                 barrel re-exporting types/wire + types/collected

  public/      reporter, config-wrapper, global-setup, selection, step, options,
               piwi-config (the '@piwi' config section)            ← the supported API
  cli/         the `piwi` command line (package.json `bin`, its own tsup entry):
               index (the command switch), one file per command (init, skills, gate,
               quality-report for `report`, coverage, select for `select` and `run`,
               probe, flake, ai, codegen, preflight, bug, mcp); detect, configure (what
               init inspects and edits), add-reporter (`run`'s --add-reporter),
               report (the step results init and skills print)
  internal/
    submit/     run-submitter, uploader, serializer, storage-quota (the dashboard's
                storage quota as it answered the run), read-only (the lines said
                as the dashboard refuses a write as read-only and as the copy is saved)
    transport/  http-client (+ HttpError, the code a dashboard's refusal names
                read through @piwitests/core/refusal), backend-request
    streaming/  stream-manager, stream-buffer, bounded-queue, crash-recovery,
                live-resources (a watched run's CPU, memory and open pages,
                posted as it runs)
    collect/    metadata-collector, error-text, test-meta, external-ids,
                resource-verdicts (the censuses stitched into leaked, idle,
                piling-up and handle findings; probable ones from the steps
                of tests without the fixtures), process-sampler (the run's
                processes and the machine, sampled from the reporter),
                machine-panel (the end-of-run CPU, memory and disk lines),
                resource-wire (what the server receives), coverage-settings,
                server-coverage (the backends' collect and run endpoints,
                batched per origin), test-coverage (each test's coverage field,
                the wait before its result streams, the run's coverage),
                blob-ids (the git blob of each covered file), source-checksums,
                pause-events (the stops a test made, at the pause bar or in
                the editor, as the `pause` step events the dashboard draws and
                the step statistics leave out), run-errors (what the run keeps
                of an error outside any test, from `onError`), test-output
                (what it keeps of what an attempt wrote to stdout and stderr),
                only-visible (whether a test's context found only visible
                elements, `piwi-context-options` or the project's `use`: its
                calls' locators are stored without the `visible()` Playwright adds)
    manifest/   collect (the committed manifest, `/__piwi/manifest` per base URL or origin),
                run-manifests (the instrumented origins the run reached beyond its base URLs,
                fetched as each is first seen, uploaded once the run is submitted)
    files/      file-handler, compression, html-report (the folder the run's html
                reporter writes its report to)
    capture/    capture-fixtures, locator-healing, attachments   ← runs in the worker
                quiet-capture (keeps the capture out of the test's own steps,
                trace and stack locations — Playwright internals, feature-detected)
                api-requests (the calls a test makes through Playwright's API
                request contexts: the `request` fixture, `page.request`)
                resource-ledger (the browsers, contexts, pages and API request
                contexts each worker opens, and the census per test),
                worker-metrics (what a test cost the worker and its browsers,
                and CDP reads of pages that outlive their test)
                code-reach, css-coverage (browser and style sheet coverage),
                locator-pages, page-interaction, page-inventory, failure-screenshot,
                inspect-on-failure, pick-on-failure (the failure-time overlay),
                pause-at (the editor's breakpoints: PIWI_PAUSE_AT, the stop policy
                over Playwright's debugger, the pause bar, a pick posted to
                PIWI_EDITOR_SEND), record-handoff (Record:
                the paused page relayed to the editor's recorder, PIWI_RECORD_CHANNEL),
                run-channel (the worker's run connection to the editor,
                PIWI_RUN_CHANNEL: its tests and stops out, the editor's controls in,
                a stopped page's live view and the input played on it),
                page-view (a page's screencast for a viewer outside it, paced
                and capped, a headed stop's pause bar painted over: the editor's
                view of a stop, the instance's live view),
                live-view (the worker's stream to the instance's live view,
                PIWI_LIVE_VIEW: viewers in, frames and stops out),
                pick-at (the element under a point of an image of a stopped page),
                agent-page (a stopped page read and acted on by a ref for an agent,
                its browser bound for Playwright's tools), run-events (the test's
                calls and page events, for an agent following the run and a lane
                view's events), lane-layers (a lane view's layers: page events,
                the page's text, the filmstrip of the view's own frames), live-inspect
                (Inspect: the page's DOM snapshots and their resources from its trace), live-call-log (the call
                a test is in, from the call stream or the in-process listener),
                kept-responses (the text bodies an interactive run keeps for
                Mock a request), chain-locator (a locator chain's source built
                against a page, for the locator at the editor's caret),
                region-snapshot (a region's ARIA snapshot without its secrets)
    ai/         ai-fixtures, artifact, keys, params, ground, compile, resolution
                (the authoring loop), interpreter (replay), check (`piwi ai check`)
    coverage-upload/  git-inventory, report-files (`piwi coverage upload`)
    config/     env (PIWI_* ↔ options, and the probe and flake-lab variables),
                desktop (the desktop app's discovery file), editors (the editor a run
                started in a terminal follows), dotenv (the `.env` reader)
    probe/      probe mode: plan matching, faults, the shared route interception
                (a matcher over route keys + an action), server-probe signing
    flake/      flake mode: the arm's plan, its conditions on the target's first
                page, the results file; lab (the command line's side of an arm)
    support/    logger, limiter, ci, ci-output, terminal, failure-links, run-url, instance-id,
                system-readers (`/proc`, cgroup and `ps` readers),
                cli-filters, setup-file, private-file (the temp files and their
                folder: owner-only, checked before they are read), source-snippet, worker-index, errors,
                test-run-edits, plan-skip, shard-split (what `preprocess` changes of the run),
                selection-client, selection-env, shard-info, aria-sampling,
                run-mode, test-paths, reporter-version, cli-args (how a command
                reads its arguments), connection (the commands' dashboard),
                dashboard-request (their requests to it: time limit, retries,
                errors), base-ref (the base a diff reads, fetched when the
                clone lacks it), piwi-folder (what commands keep in `.piwi/`),
                playwright-config-file, playwright-spawn (how commands start
                `playwright test` and package managers),
                base-url-check (the `checkBaseUrl` check of the global setup and `preprocess`),
                file-filter-projects (the projects the file filters leave with no test file),
                reporter-entry (whether a config's reporter entry is Piwi's),
                run-phases (the global setup's and teardown's times and `piwiStep`'s steps)
  types/
    wire.ts        EXTERNAL server contract
    collected.ts   INTERNAL in-process model

templates/skills/<slug>/SKILL.md   the agent skills (see below)
```

## Agent skills (`templates/skills/`)

Each skill is one `SKILL.md`: a YAML front matter with `name` and `description`, then Markdown instructions for a
coding agent. `src/cli/skills.ts` declares them: `SETUP_SKILL` (`setup-piwi`) and the six `WORKFLOW_SKILLS`.

They reach users' agents four ways, all from the same files:

- `piwi init` installs the workflow skills by default (`--skills` picks others), and `piwi skills add` installs
  any of them, into `.claude/skills/` unless another folder is named (`--skills-dir` for `init`, `--dir` for
  `skills add`). Each installed file is stamped with the
  package version and a hash of what was written (`@piwitests/core/skill-stamp`): a later install updates an
  untouched skill from an older release and keeps one a person edited, unless `--force`.
- The dashboard bundles the workflow skills into its build (`piwi-skills` server assets in
  `apps/application/nuxt.config.ts`) and serves each one as an MCP prompt named after it (`investigate_failure`, …),
  its description taken from `apps/application/shared/mcp-prompts.ts`.
- The desktop app installs them into a project's linked folder, from the dashboard's `/api/agent-skills`.

## Conventions

- **Imports:** Node built-ins as `import * as x from 'node:x'`; type-only imports use
  `import type` (the `node:` protocol and the type imports are lint-enforced).
- **Classes** take dependencies as `private readonly` constructor parameter properties;
  an injected `logger` defaults to `new Logger()`. Stateless logic is a plain function module.
- **Errors:** throw `HttpError(status)` for non-2xx; `catch (error)` is `unknown`: narrow
  with `instanceof`, format with `errorMessage(error)` (`internal/support/errors.ts`).
- **Types:** `strict` is on. `any` is allowed only at the Playwright reporter-API / browser
  `evaluate` boundary (with a comment) and the dynamic options merge; everywhere else use
  precise types or `unknown`.
- **Wire changes** touch `types/wire.ts` and `internal/submit/serializer.ts` together, and must
  stay structurally compatible with `apps/application/shared/types.ts` (kept in sync by the drift test).

## Lab modes: probes and flake experiments

Two env-driven modes turn a Playwright run into an experiment rather than a real
run. Each forces `retries` to 0 (`public/config-wrapper.ts`), stamps the run's
metadata at `onBegin` so every submit path carries it (`public/reporter.ts`), and
has the capture fixtures act on the matching test only. A run is one or the
other: setting both stops it with a message (`labModeConflict`).

|                | Probe mode                                     | Flake mode                                                                                                |
| -------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Switched on by | `PIWI_PROBE=1` + `PIWI_PROBE_PLAN`             | `PIWI_FLAKE_PLAN` (one arm's plan)                                                                        |
| Results        | `PIWI_PROBE_RESULTS`, one line per probed test | `PIWI_FLAKE_RESULTS`, one line per finished attempt of the target and of an `alongside`/`after` companion |
| Plan format    | `internal/probe/plan.ts`                       | `@piwitests/core/flake-plan` (`parseFlakePlan`, shared with the dashboard and the CLI)                    |
| Test match     | file + title (+ describe path)                 | the same, plus the plan's Playwright project                                                              |
| Run stamp      | `piwiProbe: true`                              | `piwiFlakeLab: { experimentId, armId }`                                                                   |

Both apply route changes through `internal/probe/interception.ts`: one
`page.route('**/*')` handler walks a list of rules. Each rule has a matcher over
route keys, which of the matching requests it acts on (every one, or the Nth after
the first navigation), and a handler. A probe installs one rule that applies its
fault (`slow` is a 5-second `delay` action). A flake arm installs one rule per
`delay` or `fail` condition, matching a request when `requestRouteKey(method, url)`
(core) equals the condition's route, the key the dashboard's flake profile names
suspects by. The route actions are `delay` (fetch, hold until `ms` after the
request started, fulfill), `status` and `abort` (`connectionreset`).

Flake mode installs the conditions on the target's first instrumented page, and the
page-creating paths await the install, so they are on before the test navigates.
`cpu` and `network` go through a DevTools session (`Emulation.setCPUThrottlingRate`,
`Network.emulateNetworkConditions`) and are reported `skipped` outside Chromium.
`alongside`, `after` and `project` are applied by the command line's Playwright
arguments and reported `by-command`. Each results line carries the attempt's
status, error signature (`flakeErrorSignature`) and whether it matches one of the
plan's, start, duration, worker and parallel index, and one outcome per condition.
Workers append whole lines (`O_APPEND`) to the one file.

## Shared core (`@piwitests/core`)

Pure cross-cutting logic (locator generation/scoring, ARIA parsing, element-match
healing, the wire leaf shapes, the locator-method list) lives in the private
`@piwitests/core` workspace package and is the single source of truth shared with
the app. The in-page overlays (the element probe, the picker, the pause bar) come
from the private `@piwitests/picker-dom` package. The reporter **`import`s both and
tsup bundles them into `dist/`** at build time, so the published package stays
self-contained: no `@piwitests/core` runtime dependency and no monorepo path in the
public `dist/index.d.ts`. Reporter-only runtime that needs Node (`captureCallerLocation`)
stays in `internal/capture/locator-healing.ts`.

## Build output

`npm run reporter:build` runs tsup (`tsup.config.ts`): it bundles `src/`, `@piwitests/core` and
`@piwitests/picker-dom` into `dist/` as CommonJS with `.d.ts`, leaving `form-data` and `@playwright/test`
external.

- The public entry (`index`) and the modules `wrapConfig` names in a config (`global-setup-module`,
  `global-setup-end-module`, `global-teardown-module`) stay at the `dist/` root, next to each other.
- The CLI is its own entry (`dist/cli/index.js`, the `piwi` bin), so the main bundle carries no CLI code.
- `capture-fixtures` is emitted as its own entry, at `dist/internal/capture/capture-fixtures.js`, because the public
  entry's types re-export `piwiFixtures` and `extendPiwiFixtures` from it.
- `templates/` ships beside `dist/` (`files` in `package.json`); `findTemplatesDir` finds it from `dist/cli/` and
  from `src/cli/` alike.

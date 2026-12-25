# The Runs window: a whole run, live, in one window

What would make the run window proof of concept part of Piwi: one window that shows every
worker of a local run as a live tile, with the test tree, the timeline and the controls beside them. It opens first in
the desktop app, then in every host that already follows runs. It is the window a developer would open in place of
Playwright's UI mode, and building it changes how the live view streams pages and how it hands out control, on the
developer's machine and on the team instance.

**Status.** The editors' part is paused until the end of March 2027, bug fixes excepted
([ROADMAP](../ROADMAP.md#paused-until-the-end-of-march-2027)).
Proposed 2026-12-13. Step 1's worker and hub half is built: frames go as bytes from the worker to the
hub (`bytes`), every page of a lane is listed and a viewer pins one (`pages`), and the editor's views get a sharper
image of a page that stood still. The desktop tray's lane view and both editors' worker panels list the pages and pin
one, and the desktop window gets its frames as bytes: step 1 is built. Bytes to the editors' pages moved to step 5,
whose page reads the hub in each editor; until then their one lane comes as base64 in the language server's
notifications, about 1.6% of a core at 15 frames a second. In step 2, each viewer of a lane names its pace and size
(`pace`): the worker sends each page at the fastest pace and the largest size its viewers ask, and the editors' worker
panels and the desktop window ask 15 frames a second. The hub tells each attempt of a run's tests as it begins and
ends (`attempt`), and the desktop window keeps them for the timeline (`@piwitests/run-model/timeline`). The desktop
app's Runs window is built (`/desktop/runs`, `DesktopRunsWindow` in run-ui): a tile a worker at 5 frames a second and
the size it shows at, one large at 15 on a click, the run's timeline, Stop, its settings, and it opens as each run the
person attends begins. A page window shows one page of a lane at its real size, or smaller to fit, from a tile, a
worker or a page of a lane's row (`desktop_open_page_window`, `/desktop/run-page`), in place of the always-on-top
worker window, and the tray's worker tabs show each watched lane's page live: step 2 is built. In step 3, Assist is
built for the desktop app's tray (`assist`): one person sends input to a watched lane's running test, the hub names
who to every connection (`HubWorker.assistant`), and the attempt carries `piwi-assisted`, which keeps it from reading
as flaky; the mouse is not yet put back where the test left it. Take over is built in the desktop app: it watches the
lane, pauses the test, turns Interact on at that stop, and **Give back and resume** resumes it. Record from here moved
to step 5: the desktop app's host declines Record, which writes into an editor, and the editors host the window
there. The desktop app's view draws what its frames never carry, from the input's answer to the person whose input
it was (`ViewOverlay`): the page's cursor and tooltip, a `<select>`'s list, whose option `choose` picks, and the
context menu, whose entries `menu` plays: step 3 is built. Step 3b is built in the desktop app: `piwi.waitForPerson` tells the hub what the test needs (`person`), the Runs window shows its worker large with
**Done** (`person-done`), its tile reads `Waits for you`, and the desktop app opens the Runs window or brings it forward, a terminal's run included, and notifies; the editors open their Runs window on a wait (step 5), and Piwi Picker
shows it in the hub's page it opens, its badge counting stops alone. Step 4 is built in the desktop app: the Runs window's Tests panel lists a linked folder's tests with Playwright's own JSON listing (`json-listing.ts`), filters them with the test search and by the last result in the window, runs a node through the main window, and runs it again on a change to its spec or a file the spec imports (`import-graph.ts`: relative imports and the nearest `tsconfig.json`'s paths), changes gathered for 400 ms and queued behind a run in progress. Spike F is measured: a cold read of 2,000 specs and 300 helpers takes 141 ms, 8.4 files a spec, and the files a change reaches 17 ms. Run on change runs a change's tests in turns by the project's results: those holding a test whose last result failed first, then those holding a test flaky among its last ten results, each three times (`--repeat-each=3`, no retries), then the rest, each turn a run of its own. **During a run**, under the Tests panel's tree, says whether a change during a run of Run on change waits for its end or stops it, its tests going again first in their turn. A node runs in the projects the panel shows of it: when the filters leave out some of its tests' projects, a case each for those it shows (`--project`). The team instance's results count too: the team project the folder is linked to answers its tests that failed last or are flaky (`test-history`, through the run target's key), which Run on change puts in its first turns with the app's own and the panel filters by, a ring marking each: step 4 is built. The UI says **Run on change**, since **Watch** names a worker's page live. In step 7, Run on change also runs, each by itself, the watched tests whose code reach ran a changed file of the application (`getCodeReachForFile`). Each worker's cost is built for the desktop app: the run's process sends what each worker process and the processes under it use once a second (`run-cost`, from the run sampler: PSS on Linux, resident memory elsewhere), the hub tells it by lane (`cost`), and a tile of the Runs window shows its CPU and memory; the process tree counts the Chromium a worker launches, and a Chromium the worker connects to on this machine (`connectOptions` to a loopback address), outside that tree, tells its processes' CPU once a second, read through a browser session of the worker's (`SystemInfo.getProcessInfo`, `browser-cost`), which the hub adds to the lane's cost, but for a browser several workers of the run share; its memory is not read, the protocol giving none per process. Step 7 is built. Step 8 is built: `npx @piwitests/reporter runs` (`npx piwi runs` once the reporter is installed) loads `@piwitests/server/runs` from the project (`RUNS_API`), or asks in a terminal before fetching it with npx and prints the command elsewhere (open question 1). The server's half starts the bundled server on a loopback port with a token of its own and a temporary data folder, opens `/desktop/runs` in an app window of the project's Playwright Chromium, the token in its cookie, and runs `playwright test` once on a copy of the config beside it, which loads the reporter by path and gives `test` of `@playwright/test` the capture fixtures for the length of the command; the Tests panel shows only in the desktop shell, which starts its runs, and the window's **Stop** only for a run it can stop, so a terminal's run keeps its Ctrl+C. While the desktop app runs, the command hands its run to the app instead: it reads the app's run channel from its discovery file as the reporter does and runs the suite on it under a ref that asks for the Runs window (`RUNS_WINDOW_REF_PREFIX`, `terminal-runs-<pid>-<time>`), which the app's dashboard window opens as the run begins; `--no-desktop` keeps a window of its own. Spike I is answered and built: in a worker of a run a hub follows, `wrapConfig` gives `test` of `@playwright/test` the capture fixtures as the worker loads the config (`live-fixtures.ts`, `liveFixtures`), as `piwi runs` does for its own runs, rather than a context hook beside them, which would have to repeat what the fixtures do per test. As each `test` made from Playwright's declares, they go last in its own record, its other fixtures as the main process lists them, so every test of the worker holds them, whichever way its spec imports `test` (CommonJS, ES module, `mergeTests`, a `test` made in a file the config imports), and the tests that share a worker in Playwright's plan still share their worker fixtures; a `test` holding them twice runs each once. A run no hub follows, a CI run included, keeps its `test`. Step 5 is begun: the editors' hub serves the Runs window's page (`apps/runs-window`, run-ui's window generated beside the language server) at `/runs/` on its own port, its stream and commands behind the hub's token as a bearer and from the page's own origin, the token handed in the address's fragment; VS Code frames it in an editor panel and a JetBrains IDE in a JCEF tab, the browser where JCEF is missing, opened by **Open the Runs window** and by a test that waits for a person (`piwi/openRunsWindow`). Piwi Picker opens the hub's page through **Every worker** on a live run of a hub whose features list `runs-window`, in a popup window of its own; its own Runs window stays, for the hubs of several editors, the desktop app's runs and CI runs. Record from here works at a Take over's stop in an editor's window, which the editor's hub offers to the connection watching the lane; the window's titles of Assert a region and Mock a request say their code goes to the editor there (`RunViewHost.codeToCopy`). The editors' pages read their stream as the desktop window does, each frame a run record of its JPEG's bytes. The editors' worker panels read their one lane as bytes too, on a lane stream of the editor's hub that the language server opens to its client alone (`piwi/laneStream`: a new token each time, no `Origin`), the frames the panel's view takes, framed as the Runs window's; while it is not open they go on `piwi/laneFrame` in base64, so the panel stays the language server's viewer and no second hub client. Step 5 is built. Step 6 is begun on the team instance: Watch all sends no image to a tile out of sight (the run page names the tiles its grid does not show, `hidden` on the watch, and a worker no watch shows hears that nobody watches it), and the instance's view takes the sharper image of a still page as the editors' and the desktop's views do, within its frame cap. Every page of a test shows as tabs on the instance's lane panel: a reporter whose instance asks `pins` lists the lane's open pages to its full views (`pages`) and streams the pages they pick beside the lane's, each frame naming its page, which the instance relays to the watches that picked it alone, the tabs being run-ui's (`RunLanePageTabs`), as in the desktop app's lane view. Watch all draws its tiles with run-ui's tile (`RunWorkerTile`), as the Runs window does, their images from the instance's own watch (`useLiveWatch`), the tile of the worker shown in full at the full view's pace. The lane panel draws run-ui's page tabs and filmstrip (`RunLaneFilmstrip`), as the desktop app's lane view does. The lane panel's call state and log, page events and page text are run-ui's too (`RunLaneCallState`, `RunLaneCallLog`, `RunLaneEvents`, `RunLaneText` and `@piwitests/run-ui/lane-text`), in the run model's words, as the desktop app's lane view shows them, which gains the text's search and the marks of the call's element. The marks of the call's element and its point over the image are run-ui's (`RunLaneMarks`, `laneMarks`), which the desktop app's lane view draws in its image's slot while its layers show a running call, and the instance's lane panel inside its zoom. Deferred from step 6: the rest of the lane panel's image, its zoom and the frames it draws from the instance's watch where the desktop's image takes input, and the instance's transport, budgets and CI controls, which stay the app's. Masking has left the test's thread (spike C, D7): the
mask's decode, paint and encode, and the filmstrip's and a large image's scaling, run on a thread of the worker
process (`pixel-thread.ts`), the masked pixels never leaving it. Measured with `jpeg-js` on a noisy page, an image
holds the test's thread up to 105 ms at 640×400 and 236 ms at 1000×640 when painted there, and 6 to 7 ms from the
thread, each image costing the same 70 to 190 ms of CPU; a page that shows a masked element streams five images a
second at most, spaced by twice the paint's time when that is longer. The still image stays a JPEG
at quality 90: a PNG would change the image's type on every wire and in every viewer, which no step has yet. Spike B is measured:
base64 in JSON costs the hub about 266 µs a 35 KB frame and 1.1 ms a 120 KB one (18% of a core for eight lanes at 15
a second), bytes near 0.3% of that. The proof of concept is removed (D12): spikes A and E run it from the commit before
its removal (`apps/run-window-poc/`). This record
takes its measures and what it showed works, not its code (D11). For local runs it takes over Part 3 of
[live-view-next.md](live-view-next.md), the test's other pages. That proposal keeps its video (Part 7) and everything
else. It revises two recorded rules, each where it says so: input only at a stop (D8) and no view shared by every
host (D1). Its open questions were decided on 2026-12-13 (D13 to D19), and it is built in Piwi itself, in the order of
[Delivery](#delivery), in three pull requests. Nothing here is on [`ROADMAP.md`](../ROADMAP.md) yet.

**Summary.**

- **One Runs window, every host.** It is a page of `packages/run-ui`. The desktop app opens it on every run, then
  Piwi Runner, the editors (a webview in VS Code, JCEF in JetBrains) and Piwi Picker, whose Runs window gives it its
  name. The dashboard's run page uses the same lane components for CI and shared runs.
- **Every worker live.** Each lane is a tile, at the pace the tile is shown at. Every page of the lane's test is a
  source: popups, new tabs, a second page. Any page opens in a window of its own at its real size, with a lossless
  image once it stops moving.
- **Help a running test.** Piwi takes input only at a stop today. Input while a test runs becomes a control level of
  its own:
  - **Watch**: no input.
  - **Assist**: input while the test runs, on local runs only, shown to every viewer.
  - **Take over**: the test pauses at its next call, takes input there, and goes on when it is given back.
- **The test tree and a watch mode** in the window: the checkout's tests as the editors list them, run by any node.
  A watched node runs again on save, chosen by what the test imports, then by what Piwi's coverage map says it reaches.
- **Waits for a person**: `piwi.waitForPerson('Type the code sent to the phone')` brings the test's tile forward and
  lets the person help it; in CI it fails at once with its text.
- **A first look with nothing installed**: `npx piwi runs` opens the window on any Playwright suite.
- **A second stream layer**:
  - frames as bytes from the worker to the window, with no base64 or JSON on the way;
  - each tile's size and pace taken from how it is shown;
  - a still frame once a page stands still;
  - masking moved off the test's thread.

  The team instance's Watch all gets the same adaptive tiles.

Of the five jobs [`ROADMAP.md`](../ROADMAP.md) says Piwi is for, this serves the fifth, **write and debug tests**: a
run watched, helped and fixed from one window. It feeds the second, **explain the failures**, by showing a failing
test's real pixels and its history at the same row.

## Terms

- **Lane**: a worker slot of a run, `parallelIndex + 1` per shard, which a view follows through its tests
  ([live-runs.md](../adr/live-runs.md) D1).
- **Page**: one page of a browser context the lane's test uses. A lane shows one page at a time and lists the others.
- **Source**: what films one page in the worker: one screencast and one still image, masked once
  (`packages/reporter/src/internal/capture/page-view.ts`).
- **Sink**: what takes a source's frames at a size and a pace: a tile, a page window, an editor's worker panel, the
  team instance's relay.
- **Driver**: who sends input to a lane: nobody, a person or an agent, one at a time (live-runs P6).

## What the proof of concept showed

A run of the sample suite on four cores, four workers, each worker's page in a tile:

- **Every worker at once costs CPU, not the run's time.** Streaming 1280×720 pages at JPEG quality 60, the
  run's CPU went from 5.7 s with no tiles to 9.3 s at 5 frames a second a tile and 12.9 s at 15, about a third of one
  core over the run. The run took 19.0 s, 19.5 s and 19.5 s.
- **A lossless frame once a page stands still makes text exact.** A JPEG frame at quality 85 is about 35 KB while the
  page moves. One PNG after 300 ms without a change is about 50 KB and costs the browser 33 ms. Chromium's WebP is half
  the size of a JPEG for 60% more browser CPU: worth it over a network, not on the same machine.
- **Input while a test runs works**, through the page's own mouse and keyboard. The examples' tests that wait for a
  person need it: one waits for a code typed into the page, another for a confirmation in a popup.
- **The browser's own surfaces can be drawn by the viewer.** The browser draws a `<select>` list, the context menu,
  the mouse cursor and a `title` tooltip outside the page, so no frame has them. Read-only functions run in the page
  (`in-page.mjs`), and the window draws each of them in the browser's place.
- **A worker's pages are a list, not one page.** The page the test acts on shows on top, and the others are listed with
  their address and viewport. A popup or a second page shows as it opens. A page opens in its own window at its real
  size, and a headed Chromium's real window can be brought on screen.
- **CPU and memory per worker, every second.** Chromium's processes come from its `SystemInfo`, and Firefox's from the
  process tree on Linux. This shows which worker's browser is heavy while it runs.
- **Firefox needs no DevTools port.** Its pages stream through Playwright's own `page.screencast` inside the worker.
  Its WebDriver BiDi port breaks Playwright's driving of the browser.

What it does that Piwi must not do:

- **A DevTools port per worker.** For as long as the run lasts, any program on the machine can connect to each
  worker's Chromium. The live-runs record keeps Playwright's `browser.bind` as a hand-off at a stop, never everyone's
  watch channel, for the same reason.
- **Playwright internals to find the worker's Playwright and its contexts**: a search of `require.cache`, and the client
  instrumentation's `runAfterCreateBrowserContext`. Piwi's capture fixtures reach the page through the public API, and
  make their own calls internal through the feature-checked `internalCall` (`quiet-capture.ts`).
- **A runner and a socket of its own**, beside the hubs Piwi has (live-runs D9: one owner per run, no daemon).
- **No masking**, which live-runs D3 asks of every sink, the local one included.
- **Input that races the test**: nothing tells the test, the other viewers or the results that someone acted on the
  page.

## What Piwi has

| Part                  | Today                                                                                                                                                                                                                                                            | Where                                                                                                                                       |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Run channel           | One connection per worker, for its whole life, to the hub's socket (`PIWI_RUN_CHANNEL`): newline-delimited JSON. A lane's frames are `lane-frame` messages, their JPEG in base64.                                                                                | `packages/core/src/run-channel.ts`, the reporter's `capture/run-channel.ts`                                                                 |
| Hubs                  | The process that started the run: the editor service, the desktop app's server or Piwi Runner's host. Loopback WebSocket for native clients and Piwi Picker, tokens, a closed command set.                                                                       | `packages/editor/src/run-hub.ts`, `shell-runs.ts`, `packages/core/src/run-hub.ts`                                                           |
| Lane feed             | One source per lane, shared by its sinks at the largest size any of them asks for, paced per sink. Editor: 1280×800, quality 60, 10 a second. Team: 640×400, quality 50, 4 a second. A watched test may spend 400 ms of CPU a second more than an unwatched one. | `lane-feed.ts`, `page-view.ts`, `packages/reporter/tests/run-channel-lane-cpu.spec.ts`                                                      |
| The page a lane shows | The stop's page, else the `page` fixture's, else the latest call's, else the last opened. A viewer cannot pick another.                                                                                                                                          | `lanePageShown` in `lane-feed.ts`                                                                                                           |
| Pause and input       | Playwright's `context.debugger` pauses. Breakpoints, Step and Finish are a policy applied in the worker. **Interact** sends mouse, wheel, key and text events at a stop alone: 50 a message, 200 a second, one driver.                                           | `pause-at.ts`, `packages/core/src/run-view.ts`, `packages/run-model/src/view-input.ts`                                                      |
| At a stop             | Hold failures; Pick on the image; Record, Assert, Mock; Inspect; the trace view of the running test; Open the trace so far                                                                                                                                       | `pick-at.ts`, `app/utils/lane-trace-source.ts`, [run-control.md](../adr/run-control.md)                                                     |
| Test tree             | `playwright test --list`, a node per project, run by the narrowest filter: in the editors alone                                                                                                                                                                  | `packages/editor/src/test-listing.ts`, `test-tree.ts`, [ide-test-tree.md](../adr/ide-test-tree.md)                                          |
| Desktop               | The Local runs tray (600 px), the run page, an always-on-top window for one worker. Frames reach the window as base64 in an EventSource.                                                                                                                         | `DesktopRunSession.vue` and the `DesktopRun*` components of `packages/run-ui`, `useDesktopRunHub.ts`                                        |
| Team instance         | The lane panel, Watch all (320 px tiles, one image a second), and the workers' timeline with live CPU and memory, for CI and shared runs                                                                                                                         | `apps/application/app/components/run/LanePanel.vue`, `RunWatchAll.vue`, `WorkersTimeline.vue`, the reporter's `streaming/live-resources.ts` |
| Agents                | `run_start`, `run_list`, `run_follow`, `run_control`, `page_snapshot`, `page_act` by element ref at a stop, `page_locator`, `code_write`                                                                                                                         | `packages/editor/src/run-agent.ts`                                                                                                          |

What is missing:

1. **No local grid.** Watch all exists only on the team instance, for CI and shared runs. The hub allows 64 watched
   lanes, but no local surface tiles them.
2. **One page a lane.** A popup, a new tab or a test's second page is not shown (live-view-next Part 3).
3. **Input at a stop alone.** A test waiting for a person cannot be helped while it waits.
4. **Frames as text.** Base64 inside JSON on the run channel, and again in the desktop window's EventSource: a third
   more bytes and a JSON parse for each frame, at every hop.
5. **Masking on the test's thread.** About 48 ms an image at 640 px and 170 ms at 1000×640, so a page showing a masked
   field streams two frames a second at most.
6. **Two lane interfaces.** The dashboard's `components/run/` and run-ui's `DesktopRun*` components do the same job
   apart. On the desktop, the tray and the run page each lack what the other has (live-runs DK5, DK6).
7. **No watch mode anywhere.** The editors re-list tests when a file changes, and never run them again.
8. **A spec without the capture fixtures has no lane view.**
9. **The trace caps the frames.** The trace that `wrapConfig` turns on is the page's first screencast client, so live
   frames stay near 800 px whatever the viewer asks (RT18).

## Can it take UI mode's place?

UI mode is the window people open to list, run, watch and debug their tests. Piwi has answered it twice:

- [trace-view.md](trace-view.md) leaves it out of scope: "Piwi's own run tools cover it (editors, Local runs, Piwi
  Runner)". Covered, but spread over several tools.
- [run-control.md](../adr/run-control.md) D11: work with Playwright's own tools rather than rebuild them.

This plan gathers those tools in one window and adds what UI mode cannot do. It does not copy UI mode, connect to the
test server behind it or change how Playwright's tools work with a run (D10).

| What UI mode is opened for                             | In the Runs window                                                                                      | Built?                            |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- | --------------------------------- |
| List and filter the tests (text, status, project)      | The editors' tree, served by the hub, with the last result of each test here and on the team instance   | In the editors; new in the window |
| Run a test, a file, a project; stop                    | Commands built by the hub, as every run of the editors and the desktop app is                           | Built                             |
| Watch a test: run it again on save                     | By its imports, then by the coverage map (Part 5)                                                       | New                               |
| See the running test                                   | Every worker at once, in the pixels the browser painted; Inspect and the trace view on the running test | Built, the grid new               |
| Actions, timeline, the page before and after each call | The trace view, which reads a running test's trace (phases 0 to 5 of [trace-view.md](trace-view.md))    | Built                             |
| Pick a locator                                         | Pick on the image; the picker at a headed stop; the locator engine                                      | Built                             |
| Console, network, errors, source, attachments          | The trace view's tabs; the lane's layers                                                                | Built                             |
| Show the browser                                       | Run headed, **Show the browser** at a stop, a page in its own window                                    | Built, the window new             |
| Update snapshots                                       | A run option                                                                                            | New, small                        |

What it adds:

- **Every worker at once, in real pixels.** UI mode shows one test's DOM snapshots as the trace grows. The window
  shows what each browser painted: a canvas, a video, WebGL, a cross-origin frame, the real fonts. It also shows each
  test's popups and tabs.
- **Hands on a running test**: Assist, Take over, breakpoints from both IDEs, Hold failures.
- **History at every row**: the flaky score, the last CI result with its error
  ([compare-with-team.md](../adr/compare-with-team.md)), and the failure's cluster.
- **What each worker costs**, live.
- **Agents in the same lanes**: an agent follows and drives the lanes a person watches, and the person takes the wheel
  with a click.

What stays Playwright's:

- UI mode stays a **Run once** choice of the desktop app (`app/utils/local-run-args.ts`), unattended as today.
- The reporter stays out of UI mode (live-runs, "Origins").
- A run can still be bound for `playwright-cli attach` (run-control D11).
- Piwi's copy says what the window does; it never says that it replaces a Microsoft tool.

## Part 1: One window, every host

- **A page of `packages/run-ui`**, laid out as the proof of concept is:
  - the runs (this hub's and its peers'), then the test tree of the selected run's project;
  - the grid of lanes, or one lane large with the others small;
  - the timeline of attempts per lane;
  - the focused lane's panel: its call, its layers, Inspect;
  - the Settings.

  Decisions shared with Piwi Picker stay in the framework-free `packages/run-model`.

- **Desktop app.** A Tauri window on the sidecar's origin, opened by a guarded command as
  `desktop_open_worker_window` is, and shown by every run the app starts.
  - The tray keeps a compact layout of the same page in place of its own live view, and the always-on-top worker
    window becomes one page window.
  - The window takes the app's icon, Dock entry, taskbar progress and notifications. The proof of concept's 16-pixel
    window icon and Chromium's Dock icon do not apply.
- **Piwi Runner**: the same page, without Inspect, as its run view is today.
- **Editors.** The editor service serves the page on the loopback interface, behind its hub token. VS Code opens it in
  a webview panel; JetBrains in a JCEF tool window, or the system browser where the IDE has no JCEF (D17; live-runs
  open question 9). The worker panel stays, for one lane beside the code, and reads its frames as bytes through the
  same connection (Part 3).
- **Piwi Picker's Runs window** opens the hub's page in its window (D16): the same code as every host. The extension
  keeps its pairing, its shortcuts and Pause all, Resume all and Stop.
- **Team instance**: the run page uses the same lane components for CI and shared runs (Part 7).

## Part 2: Sources: every page, from inside the worker

- **Every page is a source.** The sources are the pages of every context the test uses (`context.pages()`,
  `context.on('page')`).
  - A lane lists its pages with their address and viewport (`lane-pages`). It shows `lanePageShown`'s pick unless a
    viewer pins another page (`pins`, four a lane at most). A page's title would take a call into the page, so the
    list leaves it out. Built.
  - A page is filmed only while a sink watches it, each within the lane's CPU budget, a page pinned and shown once.
- **From inside the worker, for every browser**: `page.screencast` in `page-view.ts`, which covers Chromium, Firefox, a
  remote browser through `connectOptions` and, once tried, WebKit (spike E). No DevTools port.
  - What only Chromium offers goes through a browser session the worker opens itself (`newBrowserCDPSession`): the
    window's bounds, to bring a headed browser on screen.
- **A still frame.** Once a page has not changed for 300 ms, the source sends a sharper image of it
  (`page.screenshot`, an internal call), a second apart at most, to the sinks that ask for one: a JPEG at quality 90
  now, a PNG once masking leaves the test's thread. Text is legible, and a still page is no longer held to the trace's
  800 px (RT18). Built: `PageViewOptions.still`, `LaneSink.stillQuality`.
- **The browser's own surfaces.** The window draws the `<select>` list, the context menu, the cursor and the tooltip
  from what read-only functions report from the page.
  - These functions are fixed in the reporter and run as internal calls, never sent by the hub (run-control D8).
  - They add nothing to the DOM (run-control D7).
- **Without the capture fixtures.** In a worker of a run a hub follows, `wrapConfig` gives `test` of
  `@playwright/test` the capture fixtures, so a spec written without them still gets its tiles, whichever way it
  imports `test` (spike I). Built.

## Part 3: The stream

- **Bytes end to end.** The run channel carries frames as run records: a zero byte no JSON line starts with, then the
  length-prefixed header and bytes of `@piwitests/core/live-view`'s live messages (`encodeRunRecord`), among the
  lines.
  - It does so behind a feature, `bytes` (live-runs D11): the hub tells a worker that lists it (`bytes`), so a hub
    that predates it never receives one, and needs no lenient reader. Built.
  - The hub forwards the bytes as they came.
  - The desktop window reads its stream (`/api/desktop/runs/events`) in the run channel's framing: each message a
    line, each frame a run record of its message and its JPEG, drawn from a `Blob`. The stream keeps its route, its
    authentication and its backpressure; a transport without bytes, the hub's WebSocket, still gets base64. Built.
  - The editors' pages read the hub's WebSocket behind the hub token in place of base64 in the language server's
    notifications, with step 5's page: the connection that page opens, its webview's origin allowed by name, is the
    one they need. A connection of their own before it would be a second hub client in each editor, for one lane.
- **Each sink asks for what it shows.** Size: the CSS pixels it draws at, times the screen's pixel ratio. Pace, by how
  it is shown:

  | Shown as                                 | Pace        |
  | ---------------------------------------- | ----------- |
  | The focused lane, a page window          | 15 a second |
  | Another tile in sight                    | 5 a second  |
  | Off screen, a hidden or minimized window | 0           |

  These are the defaults (D19); the Settings change them.

  The worker films each page at the largest size and pace asked, as `lane-feed.ts` does, and each hop keeps the latest
  frame of a page that a slower reader missed.

- **The budget leads.** The lane CPU budget of 400 ms a second stays the rule. Each tile shows its worker's CPU, and
  when the worker nears its budget the tile says so ("2 a second: the worker is busy") before the test slows.
- **Masking off the test's thread.** The JPEG work of `live-mask.ts` moves to a worker thread of the worker process
  (spike C). Masked pixels still never leave that process (live-runs D3 stands). A page with a password field then
  streams like any other.
- **Encodings.** On the developer's machine: JPEG while the page moves, a sharper JPEG once it stands still, PNG once
  masking leaves the test's thread. VP9 stays
  live-view-next Part 7's, for the team instance.

## Part 4: Control: Watch, Assist, Take over

Each lane has one driver, as today. What the driver may do has three levels:

- **Watch**: no input. Every view opens on it.
- **Assist**: input while the test runs.
  - **Who and where.** Local runs only: run-control D8 and [ci-run-control.md](../adr/ci-run-control.md) D6 stand.
    Assist is asked for per lane and lasts until the test ends.
  - **Shown to everyone.** Every viewer of the lane sees "Assisted by Ada", and an assisted attempt is interactive
    (live-runs D13): no notification, no pull-request feedback, and its time is left out of Stuck?.
  - **Kept, out of the scores** (D14). The attempt is stored with its mark (`piwi-assisted`, carried onto its later
    retries) and never reads as flaky, in the scores and trends as on the run's page. A test stopped at a breakpoint
    still counts (run-control D10): a stop changes nothing on the page, input does.
  - **How input reaches the page.** Through the page's mouse and keyboard, as internal calls, as **Interact** sends it.
    When Assist ends, held buttons and keys are released and the mouse goes back where the test left it (spike D).
  - It revises the rule that input needs a stop (`run-model/view-input.ts`, the `stop` field of `input` on the wire),
    for local runs alone.
- **Take over**: `context.debugger.requestPause()`, then **Interact** at the stop as today; **Give back** resumes.
  - A test inside a long call, such as an `expect` waiting for a person, pauses only once that call ends (live-runs
    DK2). The window says so and offers Assist meanwhile.
  - **Record from here** at that stop sends the record intent, and the IDE client writes the code (run-control D6).

- **Waits for a person.** A call of the capture fixtures names the wait:
  `await piwi.waitForPerson('Type the code sent to the phone', { until: page.getByText('Signed in') })`.
  - While it waits, the tile comes forward, the desktop app notifies, and Assist is granted for that test alone. The
    wait ends when `until` shows, when the person clicks **Done**, or at its timeout.
  - In CI or an unattended run, where nobody can help, it fails at once with its text (D15).
  - The wait is a step of the test, named by its text, and its time is left out of Stuck? and of the test's timeout,
    as a pause is.
- **Agents hold the wheel the same way.** An agent acts at a stop by element ref (run-control D13). The window marks
  each of its actions on the tile at the action point, and a person's click takes the wheel back (live-runs P6).

## Part 5: The test tree and watch mode

- **The tree.** The hub lists the tests as the editors do (`test-listing.ts`) and serves the tree to the window.
  - It filters by text, by status (the last result here and on the team instance), by project and by tag.
  - A node runs by the narrowest filter Playwright takes (`test-tree.ts`).
- **Watch mode.** A node marked watched runs again when one of these files changes:
  1. its spec file, or a file the spec imports, from the import graph the hub reads with the project's resolution
     (spike F);
  2. a file of the application the test reaches, from Piwi's coverage map
     ([combined-code-coverage.md](../adr/combined-code-coverage.md),
     [coverage-and-the-test-map.md](../adr/coverage-and-the-test-map.md)), when the project collects coverage.
- **Order.** The test that failed last runs first, and a test flaky in its history runs three times, as **Verify ×3**
  does.
- **Timing.** Changes are debounced. A run in progress is stopped or queued, as the Settings say.
- **Why not Playwright's.** Playwright's `--only-changed` compares with git, and Playwright refuses it in UI mode and in
  its own watch mode; its test server serves one client. The hub chooses the files itself (D9).

## Part 6: CPU, memory and the timeline

- **Each worker's cost, every second**, on the developer's machine:
  - the worker's Node process, from the reporter's sampler (`collect/process-sampler.ts`, `capture/worker-metrics.ts`);
  - its Chromium's processes, through a browser session of the worker's (`SystemInfo.getProcessInfo`);
  - Firefox's and WebKit's processes, from the process tree;
  - memory as PSS on Linux and resident memory elsewhere.
- **The timeline of attempts per lane**, as the proof of concept draws it, on the model of `WorkersTimeline.vue`, so
  the team instance and the window read one timeline.

## Part 7: The team instance's live view

- **Shared components.** Watch all and the lane panel move onto run-ui's lane components, with a transport for the
  instance's stream beside the hub's.
- **Adaptive tiles.** The focused tile gets the full pace, the others one image a second, and hidden tiles none. The
  instance's per-run budgets stay: 16 watches, 4 a person, 4 MB a second.
- **A still image** of a page that has stopped moving.
- **Every page of a test as tabs** (live-view-next Part 3), within the run's byte rate.
- **No input.** ci-run-control D6 stands. A run a developer shares takes input only on their machine (live-runs D7).

## Part 8: A suite with nothing installed

- **One command for a first look**: `npx piwi runs` in a project that has the reporter, `npx @piwitests/reporter runs`
  in one that has nothing of Piwi (D18).
  - The reporter's CLI holds no hub and no window: they are FSL. It loads `@piwitests/server` at run time, from the
    project or from npx's cache, as it loads `@piwitests/shards`, and checks its API version. When neither has it, the
    CLI says which command fetches it, and in a terminal asks before running it.
  - The server's half runs a hub and the window for the folder. It wraps the folder's config in a copy for the length
    of each command, as the proof of concept's `--config` does; the copy loads the reporter and its capture by path, so
    nothing goes in the project's `package.json`.
- **Where it opens**: in the desktop app when it is installed, else in an app window of Playwright's Chromium.

## Decisions

|     | Decision                                                                                                                                                                                                                                                                                   | Why                                                                                                                                                                                                                                                                |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1  | **One window, a page of `packages/run-ui`, in every host**; the dashboard's run page uses its lane components. Revises live-runs' "Not in this plan", which left a renderer shared by every host out: the editors and Piwi Picker host the page, and keep their native views for one lane. | A grid with page windows, a timeline and a tree is too much to write again in Swing, a VS Code webview and an MV3 page. The dashboard's `LanePanel` and run-ui's `DesktopRun*` components already do one job twice (live-runs DK5); the tray is 600 px wide (DK6). |
| D2  | **A view of a hub's run, never a runner of its own.** Runs start as they do today: commands built by the editor service, the desktop app's `spawn_tests`, Piwi Runner's requests.                                                                                                          | Live-runs D9: one owner per run, no daemon. The proof of concept's runner is what made it stand apart.                                                                                                                                                             |
| D3  | **Frames from inside the worker, for every browser; no DevTools port.**                                                                                                                                                                                                                    | It covers Firefox, WebKit and remote browsers. A port opens the browser to every program on the machine, the reason live-runs keeps `browser.bind` as a hand-off.                                                                                                  |
| D4  | **Every page a source**, one screencast a page shared by its sinks at the largest size asked.                                                                                                                                                                                              | Playwright gives a page one screencast client; the proof of concept showed that popups and second pages matter (live-view-next Part 3).                                                                                                                            |
| D5  | **Bytes end to end**, as `@piwitests/core/live-view`'s live messages behind a mark byte, behind the `bytes` feature.                                                                                                                                                                       | Base64 adds a third and a JSON parse at each hop; the framing exists for the team instance; live-runs D11.                                                                                                                                                         |
| D6  | **Size and pace per sink from how it is shown; a lossless still when the page stops.**                                                                                                                                                                                                     | Measured: 15 frames a second a tile more than doubled the run's CPU and 5 added 60%; one PNG costs 33 ms of browser CPU and makes text exact.                                                                                                                      |
| D7  | **Masking stays in the worker process, off the test's thread.**                                                                                                                                                                                                                            | Live-runs D3 stands; at 48 to 170 ms an image on the test's thread, a masked page is held to two frames a second.                                                                                                                                                  |
| D8  | **Three control levels. Assist for local runs alone, one driver, shown to every viewer, an assisted attempt interactive.** Revises the rule that input needs a stop, for local runs.                                                                                                       | Tests that wait for a person can be helped only while they run; run-control D8 and ci-run-control D6 stand.                                                                                                                                                        |
| D9  | **Watch mode is decided by the hub**: imports, then the coverage map. Not Playwright's test server or `--only-changed`.                                                                                                                                                                    | The test server serves one client; `--only-changed` compares with git and is refused in watch mode; the coverage map is what Piwi knows that Playwright does not.                                                                                                  |
| D10 | **Playwright's tools keep their place**: UI mode stays a **Run once** choice, a run can be bound on request (run-control D11), the reporter stays out of UI mode.                                                                                                                          | The window adds to Playwright's tools; it does not take them away.                                                                                                                                                                                                 |
| D11 | **The proof of concept's code does not move into the reporter.** The worker's half is written in the reporter (MIT), on `page-view.ts` and `lane-feed.ts`. The window's code may move from `apps/run-window-poc/` to run-ui and the desktop app, FSL to FSL.                               | The root guide's licensing rule; run-control D12.                                                                                                                                                                                                                  |
| D12 | **The proof of concept is removed** once the window has its grid and its control (step 3).                                                                                                                                                                                                 | Two windows for one job would read as two products.                                                                                                                                                                                                                |
| D13 | **The name is the Runs window, in every host**; Piwi Picker's window becomes one host of it.                                                                                                                                                                                               | One vocabulary across the tools (live-runs DK17, [developer-loop-audit.md](developer-loop-audit.md) §9); "run window" is one letter from it.                                                                                                                       |
| D14 | **An assisted attempt is kept, marked interactive, and left out of flaky scores and trends.**                                                                                                                                                                                              | It is a real result someone helped, not a signal of the suite. A breakpoint's attempt still counts (run-control D10): a stop changes nothing on the page.                                                                                                          |
| D15 | **`waitForPerson` fails at once with its text in CI and in unattended runs.**                                                                                                                                                                                                              | Nobody can help there; failing at once costs no time and says what needed a person.                                                                                                                                                                                |
| D16 | **Piwi Picker opens the hub's page.**                                                                                                                                                                                                                                                      | One implementation of the grid, the timeline and the tree.                                                                                                                                                                                                         |
| D17 | **JetBrains hosts the page in JCEF, the system browser where JCEF is missing.**                                                                                                                                                                                                            | Inside the IDE as in VS Code; some IDE builds turn JCEF off.                                                                                                                                                                                                       |
| D18 | **`npx piwi runs` is the first look**, the reporter's CLI loading `@piwitests/server` at run time.                                                                                                                                                                                         | The command people already have; the FSL hub and window stay out of the MIT package, as `@piwitests/shards` does.                                                                                                                                                  |
| D19 | **5 frames a second a tile, 15 for the focused lane and page windows, none off screen**, by default.                                                                                                                                                                                       | Measured: 5 a second a tile added 60% to the run's CPU on four cores, 15 more than doubled it.                                                                                                                                                                     |

## Spikes

|     | Question                                                                                                              | How                                                                                                                                                  |
| --- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| A   | What does filming Chromium from inside the worker cost against a DevTools port, at four tiles and 15 frames a second? | The proof of concept has both paths: test durations, the worker's event-loop delay, the run's CPU.                                                   |
| B   | What do bytes save on the run channel?                                                                                | Hub CPU and frame latency for eight lanes at 15 a second, base64 in JSON against live messages.                                                      |
| C   | Does masking in a worker thread free the test?                                                                        | Frames a second with a password field in sight, CPU on the test's thread, the same masked pixels.                                                    |
| D   | What happens to Assist's input during a call that waits?                                                              | An `expect` polling, an actionability wait, a navigation; the mouse and keys after Assist ends.                                                      |
| E   | Does WebKit's `page.screencast` stream and take input?                                                                | The proof of concept's `all` example with a WebKit project.                                                                                          |
| F   | Can the hub read a spec's import graph as Playwright's loader resolves it?                                            | TypeScript paths, ESM and CJS; the cost on a repository of 2,000 specs.                                                                              |
| G   | Can Tauri's webviews draw eight tiles at 15 frames a second?                                                          | `createImageBitmap` on canvases in WKWebView, WebView2 and WebKitGTK: the window's CPU.                                                              |
| H   | Does JCEF host the page in JetBrains?                                                                                 | The loopback page with the hub token: input, focus, the keys the IDE keeps.                                                                          |
| I   | Can `wrapConfig` follow contexts without the fixtures, safely?                                                        | The client instrumentation's context hook across the Playwright versions the reporter supports, feature-checked; what it loses against the fixtures. |

## Delivery

Each step is usable on its own; sizes are relative (S, M, L). The steps land in three pull requests: steps 1 to 3
(the stream, the desktop window and control), steps 4, 7 and 8 with waits for a person (the tree, watch mode and the
first look), then steps 5 and 6 (the other hosts and the team instance).

| Step | Content                                                                                                                                                                                                | Size |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- |
| 1    | **Bytes and pages** (core, reporter, editor hub): frames as live messages, every page a source, still frames. The editors' worker panel and the desktop's lane view show popups and exact text. Built. | M    |
| 2    | **The window in the desktop app**: run-ui's grid, timeline, page windows and Settings; the tray takes its compact layout.                                                                              | L    |
| 3    | **Control**: Assist and Take over; the viewer's lists, menu, cursor and tooltip; the proof of concept removed.                                                                                         | M    |
| 3b   | **Waits for a person**: `piwi.waitForPerson`, the tile forward, the desktop's notification, Done.                                                                                                      | S    |
| 4    | **The test tree and watch mode by imports** in the window.                                                                                                                                             | M    |
| 5    | **The editors and Piwi Picker** host the window; the editors' pages read their frames as bytes; Record from here at a Take over's stop.                                                                | M    |
| 6    | **The team instance**: the run page on run-ui's lane components; adaptive Watch all, still images, other pages.                                                                                        | M    |
| 7    | **Watch mode by the coverage map**, each worker's cost live.                                                                                                                                           | S    |
| 8    | **A suite with nothing installed**: `npx piwi runs`.                                                                                                                                                   | S    |

The run channel's new feature and messages join [1.0-stabilization.md](1.0-stabilization.md) as they are built.

## Security

- **The hub's rules stand**: loopback, tokens, a closed command set, nothing evaluated (run-control D8). The functions
  read in the page are the reporter's own.
- **No DevTools port** (D3).
- **Assist** is for local runs, one driver at a time, shown to every viewer. Never in CI, never through the team
  instance.
- **Masking** covers every sink (live-runs D3). Live-runs open question 1, masking while someone types at a stop,
  applies to Assist too.
- **The page served by the editor service** needs the hub token, and web pages are refused (live-runs D8). A
  webview's origin is allowed by name.
- **Local pixels never leave the machine** (live-runs D14).

## Risks

- **CPU.** Tiles cost: 15 frames a second a tile more than doubled the run's CPU on four cores. The defaults are 5 a second a
  tile and 15 for the focused one, and the pace drops when a worker nears its budget.
- **Assisted results.** A pass someone helped is not a pass of the suite: it is marked interactive and left out of
  flaky scores (D14).
- **Version skew.** Six release trains: features, not versions (live-runs D11).
- **Webviews differ.** WKWebView, WebView2 and WebKitGTK do not draw canvases at the same cost (spike G).
- **The trace's screencast.** It caps moving frames near 800 px. Still frames lift the cap for a still page; full-size
  moving frames need the trace's screenshots off.
- **Scope.** Large. Each step ships alone, and the proof of concept stays as the reference until step 3.

## Not in this plan

- Connecting to Playwright's test server or UI mode; a fork of Playwright.
- Going back in time beyond Inspect and the trace view (run-control, "Not in this plan").
- Stepping through JavaScript: the IDE debugger's job.
- Input into a CI page (ci-run-control D6).
- Video on the developer's machine.

## Open questions

1. **Fetching the server for `npx piwi runs`.** Decided: through npx after asking in a terminal; elsewhere the command is printed.
2. **Pace on battery.** Lower the defaults when the machine runs on battery?

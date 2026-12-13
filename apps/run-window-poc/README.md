# Run window: a proof of concept

One window for a Playwright run: the test list on the left, each worker's page live in a tile, and a timeline of every
attempt under them. You can take control of a worker's page while its test runs, and in headed mode bring that worker's
real browser window on screen. Chromium and Firefox workers show; Pop out is Chromium's.

This is an experiment to try the idea, not a feature of Piwi: nothing here is wired to the dashboard, the reporter
package or the desktop app.

## Try it

You need the repository installed (`npm ci` at its root) and Playwright's Chromium:

```bash
npx playwright install chromium
```

A suite with Firefox projects needs Playwright's Firefox too:

```bash
npx playwright install firefox
```

Then, from the repository root:

```bash
node apps/run-window-poc/start.mjs
```

A window opens with the sample suite listed. Click **Run all**. Closing the window, or Ctrl+C in the terminal, stops
everything.

### Examples

`--example` runs one of the suites in `examples/` instead, on the same shop page. `firefox` and `all` need Playwright's
Firefox (`npx playwright install firefox`).

```bash
node apps/run-window-poc/start.mjs --example all
```

| Example     | Tests | What it runs                                                                                  |
| ----------- | ----: | --------------------------------------------------------------------------------------------- |
| `firefox`   |     9 | The sample suite on Firefox                                                                   |
| `multipage` |     4 | Tests that open a popup, a new tab or a second page, on Chromium: each tile lists their pages |
| `all`       |    26 | The sample suite and the multipage tests on Chromium and on Firefox: six of them wait for you |

Each is a plain Playwright config built on the sample's (`poc.config.mjs`). From `apps/run-window-poc/`,
`npm run poc:firefox`, `npm run poc:multipage` and `npm run poc:all` run them too.

### Your own suite

`--config` runs your suite in the window instead, with no change to its tests or its config:

```bash
node apps/run-window-poc/start.mjs --config path/to/your/playwright.config.ts
```

The window runs your project's own `@playwright/test` from the config's folder (the run window's own if the project
has none), with your config's reporters and the window's. Your Chromium and Firefox projects show in the tiles; WebKit
projects and those with `connectOptions` (a remote Chromium) run as usual, without a tile. For each Playwright command it writes a copy of your config beside it
(`.run-window-<port>-<id>.config.mjs`), which imports yours, and removes it when the command ends.

**⚙ Settings** in the window's header changes, from the next run, the number of workers, whether their Chromium browsers
are headed (real windows, placed off the screen, which **Pop out** brings back) and whether headless Chromium shows
its scrollbars (Firefox runs as its project says), and at once, on every tile, the frames a second, the image quality and the lossless frame of a still
page. The command line gives the values it starts with:

| Option             | Default | What it does                                                     |
| ------------------ | ------- | ---------------------------------------------------------------- |
| `--config <file>`  | sample  | The Playwright config of the suite to run                        |
| `--example <name>` | none    | An example suite instead: `firefox`, `multipage` or `all`        |
| `--headed`         | off     | Headed Chromium browsers                                         |
| `--workers <n>`    | `3`     | Playwright workers, one tile each                                |
| `--fps <n>`        | `15`    | The most frames a second each tile streams                       |
| `--quality <n>`    | `85`    | The JPEG quality of the frames while the page changes            |
| `--port <n>`       | `7600`  | The local port of the window's server (127.0.0.1 only)           |
| `--no-window`      | off     | Opens no window: open the address it prints in a browser instead |

## What to try

The sample suite (`sample/tests/`) runs against a small shop page (`sample/app.html`) and has 9 tests:

- **cart** and **checkout**: they pass, except _Margaret pays from India_, which fails on purpose, and _applies the
  WELCOME code_, which fails its first attempt and passes its retry (flaky).
- **you**: two tests wait up to a minute for you. When one starts, click **Control** on its tile, then click **Add
  item** three times in the tile, or choose Japan as the country.

The multipage tests (`sample/multipage/`, in the `multipage` and `all` examples) each have more than one page:

- **prints the receipt in a popup**, **opens the size chart in a new tab** and **compares two carts in two pages**:
  the tile shows the newest page while the others wait in its list, and shows the shop again once the popup or tab
  closes.
- **waits for you to confirm in the popup**: the shop opens a popup and waits up to a minute. Click **Control**, then
  **Confirm order** in the popup the tile shows; the popup closes and the shop shows _Order confirmed_. To watch the
  shop meanwhile, open it in its own window with **⧉**.

While it runs:

- **▶** on a row runs that test alone (with `--test-list`); **Stop** ends the run.
- Clicking a running test in the list highlights its tile.
- **⤢** shows one worker big, with the others as thumbnails in a column beside it: a click on a thumbnail (or a running
  test in the list) shows that worker big instead, and **⤡** goes back to every worker the same size. The choice stays
  for the next runs.
- **Control** sends your mouse, wheel and keys to that worker's page, and shows the page's cursor. **Shift+Esc**
  gives control back. Under Control:
  - Drag, double-click or Ctrl+A select text; Ctrl+C (Cmd+C) copies the page's selection to your clipboard, and
    Ctrl+V (Cmd+V) types yours into the page.
  - A `<select>` opens its list in the tile: pick with the mouse, or the arrow keys, letters and Enter.
  - A right-click (or the context menu key) opens the browser's menu in the tile: Back, Forward, Reload, Copy,
    Paste, Select all, and Copy link address over a link. A page that shows a menu of its own keeps it.
  - The wheel scrolls the page, and a `title` shows as a tooltip after a moment still.
- Each tile names its worker's browser, Chromium or Firefox.
- **Pop out** (headed Chromium only) moves the worker's real window next to the run window; **Send back** puts it off the
  screen again. Every test that worker runs next opens there too.
- Under the test's step, each tile lists the worker's pages: the one it shows on top, with its address, title and
  viewport size, then the others, newest first. A test that opens a popup or a second page shows the newest; a click on
  another page shows that one instead, until a newer page opens. When the shown page closes, the tile shows the newest
  left.
- **⧉** on a page opens it in a window of its own, at its real size: one pixel of the page is one pixel on your
  screen. Made smaller, the window shows the page smaller (the bar says how much); **Real size** sizes it back.
  **Control** works there as in a tile. When that page closes, the window shows the page the worker's tile shows.
- A page of another shape than the tile (a phone's viewport) shows whole, with bands beside it.
- The run window's icon, in the taskbar of Windows and Linux, has a dot for the run: blue while it goes, then green,
  amber if a test was flaky, or red if one failed. A page window has an icon of its own.
- Each tile's footer shows the frames a second it receives and their size, and what the worker costs the machine:
  CPU in percent of one core and memory, its Node process and its browser's together. Its tooltip splits them into
  the worker, the browser process, the pages, the GPU process and the browser's other services; the header adds up
  every worker.

## How it works

The run itself is a plain `playwright test` of the suite (the sample's `poc.config.mjs` is a plain config too, and its
tests import `@playwright/test`): the window watches each worker's Chromium from outside, through the Chrome DevTools
Protocol, and each worker relays its Firefox's pages, through the worker's own Playwright.

- `start.mjs` serves the window (`viewer/`) and a WebSocket on 127.0.0.1, lists the tests with `playwright test
  --list`, and starts `playwright test` when you click Run. Only the window's own page can open its socket; the
  workers and the reporter need a token it makes at start. A window that reads frames slower than they come skips
  some, and gets the latest of each page once it catches up.
- `run-config.mjs` changes the config in each process that loads it: in a worker, it picks a free port, gives it to
  Chromium (`--remote-debugging-port`, beside the pipe Playwright drives the browser over) and tells `start.mjs`
  which lane (the worker's `TEST_PARALLEL_INDEX`) it serves. It also sets headless or headed, the window off the
  screen and the scrollbars from the Settings, and adds `reporter.mjs`. In every worker it starts `worker-pages.mjs`
  too, which waits for a Firefox context.
- `lanes.mjs` connects to that port once the browser serves it and follows the browser's pages, with their address
  and title (Chromium tells a new address, not a title the page sets afterwards: the titles are read each second). It
  streams the page the tile shows, and each page a page window watches, with Chromium's screencast
  (`Page.startScreencast`): Chromium sends the next frame once the last one is acknowledged, and each acknowledgment
  waits out the frame interval, so a page paints no more frames than the tile shows. A page that is moving to another
  process for a navigation refuses the screencast a moment: it is asked again. It plays the window's input on the page (`Input.dispatchMouseEvent`, `Input.dispatchKeyEvent`) and moves a
  headed window (`Browser.setWindowBounds`). None of it shows among the test's steps or in its trace.
- Firefox serves no DevTools port Playwright can share: its WebDriver BiDi port (`--remote-debugging-port`) works, but
  a command that reaches a page breaks Playwright's own driving of it, and Playwright drives Firefox over a pipe only
  it holds. So the worker relays its pages: `worker-pages.mjs` hooks the worker's Playwright (its client
  instrumentation, as Playwright's test runner does), follows each Firefox context's pages and opens a socket to
  `start.mjs`. It streams the pages the window asks for with Playwright's screencast (`page.screencast.start`, paced
  as Chromium's) and a lossless frame with `page.screenshot`, and plays the window's input with the page's own mouse
  and keyboard. Its calls are Playwright's internal ones, so none shows among the test's steps or in its trace.
  `lanes.mjs` takes that socket in place of DevTools: the tile and page windows work the same.
- `reporter.mjs` sends the run's events (test begin, step, end) to the window, and writes the list for `--list`.
- `usage.mjs` measures each worker once a second: Chromium lists its processes with their CPU time
  (`SystemInfo.getProcessInfo`), the worker posts its own (`process.cpuUsage()`), and the system gives each process's
  memory: PSS on Linux (`/proc/<pid>/smaps_rollup`), resident memory elsewhere (`ps`, `tasklist`). On Linux it adds
  the browser's zygotes, which Chromium leaves out of its list, and finds Firefox's processes under the worker's,
  typed by their command line (`tab` for a page).
- Each window's icon is its page's (`viewer/icon.js`, served by `start.mjs`), which Chromium gives an app window: the
  run window changes it for its dot.
- The window draws each frame on a canvas and the attempts on the timeline. A page window (`viewer/page.html`) is a
  viewer of one page: start.mjs sends it that page's frames alone, and the tile and the window share the code that
  draws a page and sends your input to it (`viewer/screen.js`).
- What the window runs in a page to read a list, a menu, the cursor or the selection is in `in-page.mjs`, the same
  for both browsers.
- A `<select>` list is drawn by the browser outside the page, where no frame shows it: a press on a `<select>` (or
  Space, Alt+Down, F4 on a focused one) opens the window's own list instead, from the options read in the page, and
  your choice sets the option and fires `input` and `change`, as Playwright's `selectOption` does.
- The browser's context menu is drawn outside the page too: on a right-click the lane watches the page's
  `contextmenu` event, and when no listener prevented it (no menu of the page's own), the window draws the menu.
  Back and Forward come from Chromium's history; in Firefox, from the page's Navigation API.
- The page's cursor and tooltip are not in the frames either: after each move the lane reads the CSS `cursor` at
  the point (for `auto`, a text cursor over text and text fields) and the closest `title`.
- Headless Chromium hides scrollbars (Playwright passes `--hide-scrollbars`): the Scrollbars setting leaves that
  option out of the launch, so they show, taking their width from the page as in a headed browser.
- Chromium offers to translate a page in another language than its own, with a language chooser. The window's own
  Chromium has translation off in its profile; a headed worker's browser gets the same setting from its settings page,
  opened off the screen in the browser's default context (which Playwright leaves alone) and closed at once.

## Limits

- **Chromium and Firefox**: a WebKit project runs without a tile, and so does a Chromium project with
  `connectOptions` (a remote browser). Playwright's screencast exists for WebKit too, so `worker-pages.mjs` could
  relay it: untested.
- **Firefox through Playwright's internals**: `worker-pages.mjs` uses Playwright's client instrumentation, its
  internal calls and its page ids (`_instrumentation`, `_wrapApiCall`, `_guid`), written against Playwright 1.66. Another
  version may change them: Firefox then runs without a tile.
- **Firefox shares the test's mouse and keyboard**: the window's input goes through the page's own `page.mouse` and
  `page.keyboard`, so a key the person holds (Shift) is held for the test too, and the test's mouse starts from where
  the person left it.
- **One screencast a Firefox page**: Playwright gives a page one `page.screencast` at a time. A test that starts its
  own on a page the window streams gets "Screencast is already started". Playwright's video recording is apart and
  works, but the page's frames then come at the video's size (800×450 for a 1280×720 page) while it moves; the
  lossless frame is full size.
- **Firefox and the Settings**: Headed and Scrollbars change Chromium only, and a Firefox window does not pop out.
- **One browser a worker**: the DevTools port goes in the worker's launch options. A test that launches another
  Chromium itself gets the same options, and that second browser shows no tile.
- **Other native popups are not in the stream**: date, time and color pickers and `<datalist>` suggestions are
  drawn outside the page. Keys still reach them, and in headed mode Pop out shows them. A `<select>` inside an
  `<iframe>` opens the browser's list, not the window's.
- **Dialogs** (`alert`, `confirm`, `prompt`) are not shown: Playwright dismisses them unless the test handles them.
- **Input races the test**: a click while a test acts on the page can change what the test sees. Control is meant for
  a test that waits: a `page.pause()`, a breakpoint, a test that waits for a person.
- **Headed windows off the screen** are tested only under Xvfb. Windows, macOS and some Linux window managers may pull
  a window back onto the screen, and a new window may take focus.
- **A DevTools port per worker**: while a run lasts, each worker's Chromium serves DevTools on a free port of
  127.0.0.1, as `--remote-debugging-port` always does. Any program on your machine can connect to it in that time.
- **A page window streams its page a second time** when the tile shows another page of the worker: the browser
  paints for both, and the worker's CPU shows it.
- **What a worker costs is its Node process and its browser's**: the worker's other processes (the `ffmpeg` that
  records videos, a server or a second browser a test starts) are not counted, nor are Playwright's runner and the run
  window. Memory outside Linux is resident memory, which counts what several processes share once for each of them.
  Firefox's processes are found on Linux only: elsewhere a Firefox worker shows its Node process alone.
- **Window icons are small**: Chromium gives an app window its page's icon at 16 pixels (32 on a 2× screen), which a
  larger taskbar scales up. On macOS the Dock shows Chromium's own icon.
- **The config copy**: Playwright reads a config from a file, so `--config` writes one beside yours for the length of
  each command. A run the window cannot end (killed with SIGKILL) leaves it there.

## Image quality

While the page changes, each tile gets JPEG frames at quality 85. Once the page has not changed for 300 ms, the worker
sends one lossless PNG frame of it, so still text is exact (the sample page moves for its first 3 seconds, then
stands still). Settings changes both while the run goes on. On 127.0.0.1 the size of a frame costs nothing that
matters: the CPU does, and these were the measures on a 1280×720 page (Chromium, 15 frames a second):

| Frames          |   Size | Text PSNR | Browser CPU over 10 s |
| --------------- | -----: | --------: | --------------------: |
| JPEG quality 60 |  25 KB |   32.2 dB |                 4.8 s |
| JPEG quality 85 |  35 KB |   34.9 dB |                 4.7 s |
| WebP quality 75 |  11 KB |   35.3 dB |                 7.4 s |
| PNG, once still | ~50 KB |  lossless |       33 ms per frame |

Chromium's screencast can send WebP too, half the size at the same quality, for 60% more browser CPU: worth it over
a network, not here.

Firefox's frames are JPEG at the same quality (40 KB at quality 30, 122 KB at 95 for this page). Firefox sends a frame
each interval whether the page changed or not: the worker forwards a frame only when it differs from the one before.

## Cost

Measured on 4 cores: 20 tests of the sample page on 4 workers, headless, 1280×720 JPEG at quality 60 with the
lossless frames on. Run CPU counts Playwright, its workers, their browsers and the run window's server; the window's
own browser is apart.

| Streaming     | Run CPU | Run time |
| ------------- | ------: | -------: |
| Off           |   5.7 s |   19.0 s |
| 15 fps a tile |  12.9 s |   19.5 s |
| 5 fps a tile  |   9.3 s |   19.5 s |

A JPEG frame of this page is about 40 KB and a lossless one 57 KB: about 510 KB/s a tile at 15 fps, 200 KB/s at 5.

## How it relates to Piwi's live view

Both stream the browser's screencast, paced the same way: Piwi's live view
(`packages/reporter/src/internal/capture/page-view.ts`) takes it through `page.screencast` and `FrameAcks` inside the
worker, and sends the frames to the dashboard, where anyone on the instance can watch a run in progress. This proof of
concept takes Chromium's from outside the run, and Firefox's through `page.screencast` inside the worker as the live
view does, from a hook the config adds: any suite shows with no fixture. It keeps everything on your machine, and adds
input while a test runs (the live view's Interact works only at a stop), the real window on demand, and the timeline
beside the tiles.

What it would take to make it part of Piwi: [`proposals/runs-window.md`](../../proposals/runs-window.md).

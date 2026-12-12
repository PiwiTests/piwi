# Run window: a proof of concept

One window for a Playwright run: the test list on the left, each worker's page live in a tile, and a timeline of every
attempt under them. You can take control of a worker's page while its test runs, and in headed mode bring that worker's
real browser window on screen.

This is an experiment to try the idea, not a feature of Piwi: nothing here is wired to the dashboard, the reporter
package or the desktop app.

## Try it

You need the repository installed (`npm ci` at its root) and Playwright's Chromium:

```bash
npx playwright install chromium
```

Then, from the repository root:

```bash
node apps/run-window-poc/start.mjs
```

A window opens with the sample suite listed. Click **Run all**. Closing the window, or Ctrl+C in the terminal, stops
everything.

**⚙ Settings** in the window's header changes, from the next run, the number of workers, whether their browsers
are headed (real windows, placed off the screen, which **Pop out** brings back) and whether headless browsers show
their scrollbars, and at once, on every tile, the frames a second, the image quality and the lossless frame of a still
page. The command line gives the values it starts with:

| Option          | Default | What it does                                                     |
| --------------- | ------- | ---------------------------------------------------------------- |
| `--headed`      | off     | Headed browsers                                                  |
| `--workers <n>` | `3`     | Playwright workers, one tile each                                |
| `--fps <n>`     | `15`    | The most frames a second each tile streams                       |
| `--quality <n>` | `85`    | The JPEG quality of the frames while the page changes            |
| `--port <n>`    | `7600`  | The local port of the window's server (127.0.0.1 only)           |
| `--no-window`   | off     | Opens no window: open the address it prints in a browser instead |

## What to try

The sample suite (`sample/tests/`) runs against a small shop page (`sample/app.html`) and has 9 tests:

- **cart** and **checkout**: they pass, except _Margaret pays from India_, which fails on purpose, and _applies the
  WELCOME code_, which fails its first attempt and passes its retry (flaky).
- **you**: two tests wait up to a minute for you. When one starts, click **Control** on its tile, then click **Add
  item** three times in the tile, or choose Japan as the country.

While it runs:

- **▶** on a row runs that test alone; **Stop** ends the run.
- Clicking a running test in the list highlights its tile; **⤢** widens a tile to the grid's full width.
- **Control** sends your mouse, wheel and keys to that worker's page, and shows the page's cursor. **Shift+Esc**
  gives control back. Under Control:
  - Drag, double-click or Ctrl+A select text; Ctrl+C (Cmd+C) copies the page's selection to your clipboard, and
    Ctrl+V (Cmd+V) types yours into the page.
  - A `<select>` opens its list in the tile: pick with the mouse, or the arrow keys, letters and Enter.
  - A right-click (or the context menu key) opens the browser's menu in the tile: Back, Forward, Reload, Copy,
    Paste, Select all, and Copy link address over a link. A page that shows a menu of its own keeps it.
  - The wheel scrolls the page, and a `title` shows as a tooltip after a moment still.
- **Pop out** (headed browsers only) moves the worker's real window next to the run window; **Send back** puts it off the
  screen again. Every test that worker runs next opens there too.
- Each tile's footer shows the frames a second it receives and their size.

## How it works

- `start.mjs` serves the window (`viewer/`) and a WebSocket on 127.0.0.1, lists the tests with `playwright test
  --list`, and starts `playwright test` with `poc.config.mjs` when you click Run. Only the window's own page can open
  its socket; the workers and the reporter need a token it makes at start.
- `fixtures.mjs` is the `test` the sample tests import. For each test it streams the page with `page.screencast`,
  paced by `FrameAcks` from `@piwitests/core/run-view` (the class Piwi's live view uses), and plays the window's input
  through the Chrome DevTools Protocol (`Input.dispatchMouseEvent`, `Input.dispatchKeyEvent`). Pop out is
  `Browser.setWindowBounds`.
- `reporter.mjs` sends the run's events (test begin, step, end) to the window.
- The window draws each frame on a canvas and the attempts on the timeline.
- A `<select>` list is drawn by the browser outside the page, where no frame shows it: a press on a `<select>` (or
  Space, Alt+Down, F4 on a focused one) opens the window's own list instead, from the options the worker reads, and
  your choice sets the option and fires `input` and `change`, as Playwright's `selectOption` does.
- The browser's context menu is drawn outside the page too: on a right-click the worker watches the page's
  `contextmenu` event, and when no listener prevented it (no menu of the page's own), the window draws the menu.
- The page's cursor and tooltip are not in the frames either: after each move the worker reads the CSS `cursor` at
  the point (for `auto`, a text cursor over text and text fields) and the closest `title`.
- Headless Chromium hides scrollbars (Playwright passes `--hide-scrollbars`): the Scrollbars setting leaves that
  option out of the launch, so they show, taking their width from the page as in a headed browser.

## Limits

- **Chromium only**: input and pop out use the Chrome DevTools Protocol.
- **Other native popups are not in the stream**: date, time and color pickers and `<datalist>` suggestions are
  drawn outside the page. Keys still reach them, and in headed mode Pop out shows them. A `<select>` inside an
  `<iframe>` opens the browser's list, not the window's.
- **Dialogs** (`alert`, `confirm`, `prompt`) are not shown: Playwright dismisses them unless the test handles them.
- **Input races the test**: a click while a test acts on the page can change what the test sees. Control is meant for
  a test that waits: a `page.pause()`, a breakpoint, a test that waits for a person.
- **Headed windows off the screen** are tested only under Xvfb. Windows, macOS and some Linux window managers may pull
  a window back onto the screen, and a new window may take focus.
- **The sample suite only**: your own tests would need to import `test` from `fixtures.mjs` and run with this
  config's reporter.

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

Playwright's screencast sends JPEG only. Chromium's own (DevTools) screencast can send WebP, half the size at the same
quality, for 60% more browser CPU: worth it over a network, not here.

## Cost

Measured on 4 cores: 20 tests on 4 workers, headless, 1280×720 JPEG at quality 60, before the lossless frames.

| Streaming     | Run CPU | Wall time |
| ------------- | ------: | --------: |
| Off           |    12 s |    21.5 s |
| 15 fps a tile |    21 s |    22.1 s |
| 5 fps a tile  |    16 s |    22.1 s |

A frame is 17–18 KB, about 260 KB/s a tile at 15 fps. A click in the window shows its result in the tile 60–100 ms
later at 15 fps. Painting 4 tiles at 15 fps costs the window's own browser about 9 s of CPU over the same run.

## How it relates to Piwi's live view

The frames come from the same place: Piwi's live view (`packages/reporter/src/internal/capture/page-view.ts`) also
streams `page.screencast` paced by `FrameAcks`, and sends the frames to the dashboard, where anyone on the instance can
watch a run in progress. This proof of concept keeps everything on your machine, adds input while a test runs (the
live view's Interact works only at a stop), the real window on demand, and the timeline beside the tiles.

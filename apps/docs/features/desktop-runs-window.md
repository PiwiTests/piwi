---
title: Runs window in the desktop app
description: "The desktop app's Runs window: every worker of a Playwright run live as a tile, sized and paced to how it shows, one worker large with its controls, the run's timeline of tests per worker, and a page in a window of its own at its real size."
lang: en-US
---

# Runs window in the desktop app

<Needs desktop fixtures />

The [desktop app](./desktop) shows a whole run in its Runs window: every worker's page live, side by side, and under
them the run's timeline. It opens as each run of tests you start in the [Local runs tray](./local-runs-tray) begins,
and **Runs window**, in the tray's head, opens it at any time; the menu beside that button turns off **Open it as each
run begins**. A run nobody attends, such as [Flake Lab](./flake-lab), a bisect or a run with `--repeat-each`, does not
open it.

## The tiles

Each worker is a tile, in the columns that show the tiles largest: its number, where it stands and its test, then its
page, the whole page fitted in the tile. A tile asks for 5 frames a second, at the size it takes on your screen, so a
small tile costs the run less than a large one; a tile scrolled out of sight gets no frames. The image dims while it
is not the page as it is now: between two tests, or across a step. While the run goes on, a tile's bar also says what
its worker and the browsers it started use now: the CPU as a share of one core (`150% CPU` is a core and a half),
each second on Linux and every few seconds on macOS and Windows, and the memory, every few seconds (PSS on Linux,
resident memory elsewhere). A Chromium the worker connects to at a `localhost` address (`connectOptions`, such as
`npx playwright run-server` or a container's port) adds its CPU each second, but not its memory, counted as this
machine's even when the port forwards elsewhere; a browser several workers share is left out of each.

<figure>
  <img src="/screenshots/desktop-runs-window.png" alt="The desktop app's Runs window during a run of four workers, its Tests panel on the left listing a linked folder's tests under a tests folder, its result chips counting the tests, two specs and a describe open with each test's last result and duration, the tests running now spinning, one test set to run on change and another under the pointer showing its actions: each worker a tile with its number, its test and its page live, a checkout cart on two and a sign-in form on two, and under them the run's timeline, one row of tests per worker, green for passed, red for failed, blue for running">
  <figcaption>A run of four workers, each page live, the run's timeline under them.</figcaption>
</figure>

A click on a tile shows that worker large, as the tray shows a worker ([Desktop app runs](./desktop-runs)): its
controls, its page at 15 frames a second with its other pages to pin, and its layers. The other workers stay as small
tiles beside it, and **All workers** goes back to the grid. A test of the run that stops, at a breakpoint, a
`page.pause()` or a failure held at its line, shows its worker large while every worker shows as a tile.

<figure>
  <img src="/screenshots/desktop-runs-window-focused.png" alt="The Runs window with worker 1 shown large, the Tests panel on its left: its test's title, its Running state, Pause and Watch, and its cart page live at a larger size, with workers 2, 3 and 4 as small tiles in a column beside it, All workers in the window's head, and the timeline under them">
  <figcaption>Worker 1 large with its controls, the other workers as tiles beside it.</figcaption>
</figure>

## Take over

**Take over**, beside **Pause** on a worker shown large and in the tray, hands you a running test's page: it watches
the worker, pauses the test at its next call that acts on or checks the page, and turns
[**Interact**](./watch-running-test#interact) on at that stop, so your clicks and keys go to the page. **Give back and
resume** turns Interact off, gives the stop back, and resumes the test. A test inside a long call, such as an `expect`
waiting for a heading, stops only once that call ends: the worker says so, and
[**Assist**](./assist-running-test) works meanwhile.

## What the page shows

A page's image is a video of it, and some of what a browser shows sits outside the page: wherever your clicks and
keys reach a page in the desktop app (Interact, Assist, Take over), the view draws it from what the page reports. The
pointer takes the page's cursor where it stops, and the page's tooltip. A press on a select list, or Space or
Alt+Down on one, opens its options over the view; choosing one picks it on the page with the events a person's choice
fires. A right click the page leaves to the browser opens its menu over the view: **Back**, **Forward**, **Reload**,
**Select all**. A select list whose `autocomplete` names a password, a one-time code or a card's number or security
code opens no list there, and every label and tooltip goes with the credentials in it hidden.

## Page windows

A tile's window button, a worker's **Open in a window**, here or in the tray, and the button beside a page in a
watched worker's row of pages open that page in a window of its own, at its real size: its viewport, as your reporter
names it. Its bar names the worker, its test, the page's address and its viewport. A window smaller than the page
shows it whole, smaller, and says at what share of its size (`1280×720 at 94%`); **Real size** sizes the window to the
page again. A window opened on a page other than the one the test shows keeps it until it closes, then follows the
test, and says so. One window a page: opening it again brings it forward. A page window opens where you left the
last one, and says how the run ended once it does.

## The timeline

Under the tiles, a row a worker and a bar a test, from its start to its end, or to now while it runs, in the color of
how it came out: passed, failed, flaky on a retry that passed, skipped, interrupted. Its tooltip names the test, its
project, its retry, how it came out and how long it took. A click on a row shows that worker large.

## Tests

The **Tests** panel, at the window's left, lists the tests of a folder linked to a project and runs them, once or
each time a file they reach changes: [Tests panel in the desktop app](./desktop-tests-panel).

## The run shown

The window shows the newest run that goes on. While several go, **Run** picks the one shown. Once a run ended, the
window keeps it and its timeline, and says how it came out, until the next run begins. **Stop** stops the run shown as
the tray's **Stop** does. The window shows the runs of the app's own server: those the app starts, and the
[runs started in a terminal](./terminal-runs) that report to it.

## Settings

**Settings** set the frames a second of a tile and of the worker shown large, from 1 to 15, the image quality of a
moving page, and whether the window opens as each run begins. **Light**, **Standard** or **Sharp**: a sharper image
takes more of the machine, a page that stands still gets a sharper image of its own whatever the choice, and a page
whose images run too long at the chosen quality goes at a lighter one. They apply at once, in every window of the app,
and are kept for the next runs. A reporter older than the app sends its moving frames at its own quality.

## From `npx @piwitests/reporter runs`

While the desktop app runs, `npx @piwitests/reporter runs` (`npx piwi runs` once the reporter is a dependency of the
project) hands its run to the app: the Runs window opens as the run begins, whatever the setting that opens it on each
run says, and shows it as a run started in a terminal, which Ctrl+C there stops. A run whose output goes to a file
or another program is one nobody attends: its failures and pauses go on. Without the app, with `--no-desktop`, under
CI, with `PIWI_EDITOR=off`, `--debug` or `--ui`, the command opens a window of its own.

## Without the desktop app

`npx @piwitests/reporter runs` opens the same window on a suite, in a project that installs nothing of Piwi. It starts a server of its own on this machine, runs
`playwright test` once with its workers attached to it, and shows the run in an app window of the project's
Playwright Chromium: its tiles, its timeline and each worker's cost. The run is the terminal's, so Ctrl+C there
stops it. The window has no Tests panel, the server keeps its data in a folder of its own, whatever `PIWI_*` settings
the shell holds, and deletes it as the command ends, and the specs get the capture fixtures for the length of the
command. The window needs a display, and closes with the run in CI. The [CLI reference](/reference/cli#runs) lists its
flags.

## Limits

- **The desktop app, the editors or `npx @piwitests/reporter runs`.** The editors open it on the runs they start
  ([Every worker at once](./watch-running-test#every-worker-at-once)), without the Tests panel. Piwi Picker's
  [Runs window](./runs-window) and the team instance show one worker at a time.
- **Pages your reporter shows.** A spec without the capture fixtures shows no page in its tile, unless the config is
  wrapped with `wrapConfig` ([`liveFixtures`](/reference/reporter-options#livefixtures)), and a reporter older
  than the app's says to update it there. An older reporter's view draws no select list, menu, cursor or tooltip,
  and its tiles show no CPU or memory.

## Related

- [Tests panel in the desktop app](./desktop-tests-panel): a linked folder's tests, run once or on each change.
- [Local runs tray](./local-runs-tray): each run the app starts, its output, **Stop** and **Run again**.
- [Desktop app runs](./desktop-runs): a worker's stops, its page and the code a stop makes.
- [Watch a local test](./watch-running-test): a test's page live in each of your tools.

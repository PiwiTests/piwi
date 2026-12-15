---
title: Watch a local test
description: "Watch the page of a Playwright test while it runs on your machine, from VS Code, a JetBrains IDE, Piwi Picker's Runs window or the desktop app: up to ten images a second, through its next tests and stops."
lang: en-US
---

# Watch a local test

<Needs reporter fixtures />

**Watch** in your own tools shows a test's page in your editor, Piwi Picker's Runs window or the
desktop app, in a run on your machine or a remote container, read-only in a CI run of your branch. On the
team instance, it is the [live view](./live-view); a run's progress and stops: [Follow a run](./watch-a-run). The page
shows up to ten images a second, through the test's next tests and stops, and the worker Playwright starts in its
place after a failure. It needs
`@piwitests/reporter` after 0.67.0 and the [capture fixtures](/guide/capture-fixtures). Nothing leaves your
machine: [what is sent](#what-is-sent-and-kept).

## Where to watch

| Where          | Open it                                                                                                                                                                 | At a stop                                                                                                                               |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| VS Code        | **Piwi: Watch a worker's test**, the eye on a worker's row of the Piwi panel's **Runs** view, or the status bar's menu during a run: `Piwi: worker 2` beside the editor | While it watches in sight, a headless stop shows there, not on the paused page, with its controls, **Interact** and the pick on a click |
| JetBrains IDEs | **Tools → Piwi → Run control → Watch a worker's test**, or a worker's row's right-click in the Piwi tool window's **Runs** tab: its **Worker 2** tab                    | While it watches in sight, a headless stop shows there, not on the **Worker 2** page tab, with its controls and **Interact**            |
| Piwi Picker    | **Watch** on a worker's row of the [Runs window](./runs-window#watch-live)                                                                                              | Its controls above the view; the stopped worker scrolls into view                                                                       |
| Desktop app    | **Watch** on a running row of its own runs opens the [Local runs](./desktop-runs#watch) tray on it                                                                      | The tray shows the stopped worker, behind its tab in a run of several                                                                   |

**Pause and watch**, which also stops the test before its next call, is **Piwi: Pause and watch a worker's test**
(**Tools → Piwi → Run control → …**), and a button beside **Watch** in the Runs window and the desktop app. With several workers, the editor asks which.

While a run is in progress, VS Code's **Runs** view and the JetBrains **Runs** tab list each run with how far it is,
each worker by its lane with its test and whether it stands stopped, and the run's page on the dashboard. A row opens
the stopped line or the test, and its buttons (VS Code) or its right-click (JetBrains) offer **Watch**, **Pause and
watch** on a test that can pause, **Resume**, **Step** except at a failure, and, for a run the editor started, **Stop
the run**. A run that can hold its failures says when it does (`Hold failures on`) and turns it over from its row.

## Every worker at once

**Open the Runs window**, on a run's row of the **Runs** view or tab, shows every worker as a tile in an editor tab,
as the [desktop app's](./desktop-runs-window) does (a JetBrains IDE without JCEF uses your browser). A test calling
`waitForPerson` opens it, and so does **Every worker** on a run in Piwi Picker's [Runs window](./runs-window).

## A CI run of your branch

A CI run of your branch shows beside your runs, read-only, and **Watch** opens its lanes from the team instance:
[CI runs in your editor](./editor-ci-runs).

## What you see

Each view names the worker by its lane (`Worker 2`) and says what it does: its running test, the call a Pause waits
in, its stop, between tests, or starting. Across a **Step**, a **Resume** or between two tests, the last image
stays until the next one comes, dimmed in VS Code, the Runs window and the desktop app, the last two marking it
**Running…**. A still page sends none. Watching pauses while the view is out of sight (another tab in front,
a minimized Runs window) and starts again as it shows. It ends when you turn it off or close the view, or as the run
ends.

## A test's pages

The view shows the test's `page`, or at a stop the stopped page. In the desktop app's tray and Runs window, VS Code's
worker panel and the JetBrains **Worker 2** tab, while the test has more than one page open (a popup, a second tab), a row over the
image names each by its address and viewport, the one the test shows marked; it needs `@piwitests/reporter` newer than
0.83.1. A click on one shows it in place of the test's
page, until **Follow the test**, a click on it again, or the page closes. A page shown so takes no clicks, keys or
pick, and the viewers of a worker show four of its pages so at most.

## Beside the image

Under the image, the editor's view, a CI run's lane included, the Runs window and the desktop app's tray show what the
pixels cannot: why the test waits, the page's events, its text and a filmstrip of its calls
([in your own tools](./live-view-layers#in-your-own-tools)). While an editor watches a worker of your run, the page's
events go to VS Code's `Piwi: Page` output, its console and uncaught errors to the JetBrains Piwi tool window's **Page**
tab, each test named as it begins.
[**Open the trace so far**](./local-traces#open-the-trace-so-far) opens Playwright's trace viewer on the running test's
trace.

## The running line

While your run goes, the editor marks the line of the call each running test is in until the test ends or stops,
naming the worker and the call: VS Code dims the line (`Worker 2 · Click getByRole('button')`), a JetBrains IDE adds an
inlay. Workers on one line share its mark (`Worker 2, Worker 4 · Click`). The watched worker's line follows its call
log; each other worker's comes from its reporter, four times a second at most, with a reporter newer than 0.71.0 (an
older one's is marked only while watched). `piwi.runningLines` marks every running test's line, the watched worker's
alone, or none ([settings](/reference/editor-settings#in-the-editor)).

## Interact

At a stop, **Interact**, beside **Watch** once the view is on, sends your clicks, the wheel and your
[keys](/reference/keyboard-shortcuts#piwi-picker-s-runs-window) on the view to the page as a person's would, the
picker and the recorder included. The first takes the stop, so an agent waits until you give it back, and the view
names who drives and watches it ([driving a stop](/guide/concepts#presence-driving-a-stop)). It stays on across the
worker's next stops, where your first input takes the stop again. **Give back**, `Esc` on the view, watching off or
refused, another lane's stop, a stop that takes no input, the view hidden or closed, or the run's end turns it off and
gives the stop back, once the input sent before has reached the page; what you hold down is let go before the test
goes on. While a pick or a check runs on the page, `Esc` skips the pick or closes the check instead; in a recording it
gives the stop back.

## Assist

Your clicks and keys can reach a watched test's page while it runs, without a stop: that is
[**Assist**](./assist-running-test), in the desktop app.

## What is sent and kept

The frames go from the test's worker only to that worker's views (an editor's, the desktop app's window, Piwi
Picker's Runs window through the extension's background worker), on your machine or through the port your IDE
forwards from a [remote window](/guide/remote-development), and to the team instance while the run is
[shared live](./share-live). The worker takes images only while a view watches it, and paints over password fields
and the fields of one-time codes and card numbers first. The editor service or the desktop app's server passes each
on, one view of the page serving every viewer. Nothing stores them.

The images follow the test's own screencast: when the test records its own (a video, a trace with screenshots), the
view takes its size and quality; when none can start, it is an image of the page twice a second. A frame over 384 KB
gives way to a lighter image, twice a second; when even that is too heavy, the view says so.

## Limits

- **One worker per editor.** The panel or tab watches one worker, a CI run's lane included: watching another moves it
  there.
- **The test's `page`.** A popup or a second page shows only where you can [pick it](#a-test-s-pages): not in Piwi
  Picker's Runs window. A download a click on the view starts and a dialog
  the page opens go to the test as its own would: Playwright deletes the download with the test's context, and
  dismisses the dialog unless the test handles it.
- **An older reporter** shows a stopped test alone: the Runs window's row and the desktop app's tray hold their
  **Watch**, saying to update it, and the editors offer no Watch for its workers.

## Related

- [Pause and step from the editor](./editor-run-control)
- [Live view of a run](./live-view)
- [CI runs in your editor](./editor-ci-runs)

---
title: Trace view
description: "Read a failed Playwright test's trace in the dashboard: every action, the page before, at the input of and after each one, and what each call did."
lang: en-US
---

# Trace view

<Needs reporter />

The trace view reads one execution's Playwright trace: every action the test ran, the page before, at the input of and
after each one, and what each call did. **Open trace**, atop the [evidence card](./evidence), opens it at
`/test-run-cases/:id/trace`. The **Screen** tab's trace list also opens it, beside **Download**. Any execution with a
trace has one, passing ones included: Playwright keeps a trace with `trace: 'on'`, `'retain-on-failure'` or
`'on-first-retry'` (see [the reporter's configuration](/guide/reporter#basic-configuration)).

<figure>
  <img src="/screenshots/trace-view.png" alt="The trace view of a failing checkout test: the time axis with the page's screencast, the action list with the failing click selected, the checkout page before the click with its card fields filled, and the details of the click, open on its call that the test timeout never let end">
  <figcaption>The trace view opens on the action that failed the test: the page as the click began, and the call the test timeout cut short.</figcaption>
</figure>

On a wide screen the view fills the window and each pane scrolls on its own. Drag the edge between two panes to resize
them; a double-click resets it.

## The actions

The list holds every action of the trace in the order they ran, each under the step, hook or fixture it ran in, with its
duration. A red dot marks an action that failed, and a paperclip with a count one that attached files. The view opens on the action whose error ended the test: after a failed soft assertion, the failure
that stopped it.

- **The chevron** folds what ran under an action. Hooks start folded unless something in them failed; a folded action
  also shows its own time, outside what it holds ("own 19ms · 140ms").
- **Filter actions** keeps the actions whose title holds the text, case and accents ignored, with the steps they ran in.
- **The arrow keys** move through the list once it has focus: **Right** unfolds, **Left** folds or goes to the parent,
  **Home** and **End** go to the first and last action shown.
- **The arrows beside the count** ("Failure 2 of 2") go to the previous or next failed action, so a failed soft
  assertion before the error that ended the test is one step away.

## The page

**Page** shows the selected action's page as the trace captured it, in one of these views:

- **DOM**: the page itself, rendered read-only, with its stylesheets and images from the trace and nothing of the
  page's own scripts run. A box marks the element the action acted on.
- **Screenshot**: the screenshot the trace took; **View larger**, or a click on it, opens it larger. At the action's
  input, a box marks the element it acted on and a dot where it clicked, from what Playwright 1.63 and later record.
- **Accessibility tree**: the page's ARIA snapshot, to read or copy (**Copy tree**).
- **Video**: the execution's [video](./run-video), where the action started (**Before**) or ended (**After**).

The screenshots and the trees are in a trace recorded with `snapshots.screen` and `snapshots.aria` (see
[trace snapshots](/operate/storage#trace-snapshots)). A view the trace holds nothing for is not offered.

**Before**, **Action** and **After** choose the moment: before the action, at its input (a click, a fill, a hover, a
check), or after it. A moment the action has nothing of is off: the view shows the nearest one it has.

Above the page is its address at that moment: the last the trace captured or the page navigated to by then.
In a trace of several pages, the pages open then are listed by browser context, the one the action ran in marked;
another page selects its last action by then.

With the pointer on another action, in the list or on the axis, **Page** previews that action's page and names it; the
selection and details stay, and its page returns when the pointer leaves.

**Open in a new tab** opens the page or the screenshot alone.

## The details

Under the page, the details of the selected action follow the selection:

- **Call**: its title, when it started (as the time axis counts: from the failure, `t-2.5s`, or from the start of a
  test that passed) and its duration; the first line of its error; an assertion's matcher, locator, expected and
  received values; for any other call, its parameters; what it returned.
- **Log**: its call log, each line timed from the action's start, under what it says: the element the locator
  resolved to, the states waited for, the retries, what took the pointer events, the value an assertion last received.
- **Locator**: what a locator you type matches on the page shown ([Locators in a trace](./trace-locators)).
- **Console**: the pages' messages and uncaught errors, and what the test wrote to stdout and stderr.
- **Network**: every request with its headers, timings and body, a WebSocket's messages and its
  [backend logs](/guide/backend-logs). Filter by text or type, sort any column, **Copy as** cURL, `fetch` or
  Playwright, or download a masked **HAR**; your route's fulfilled, continued and aborted requests are tagged.
- **Source**: where the test called it, each frame of its stack with the code around the line when the trace holds
  the sources, opened in your editor from its path.
- **Attachments**: what it and the steps under it attached (`testInfo.attach`), from the execution's files when the
  reporter kept them, else from the trace; an image and a short text show in place. The expected, actual and
  diff images of a failed `toHaveScreenshot` show as one comparison: the **Diff**, the two images **Side by side**, one
  over the other behind a **Slider**, or alternating (**Blink**).
- **Metadata**: the Playwright version, the browser and platform, the test's timeout, how the page was emulated, and
  what the trace holds or was recorded without.

**Console** and **Network** list the whole trace; **During this action** keeps what happened while the selected
action ran, and **In the range shown** what happened in the span the time axis is zoomed on. In a trace of several
pages, **Page** keeps what one page logged or requested: what the test wrote, and the requests of its own API client,
belong to no page. In **Network**, the selected action's span is shaded, **Started by this action** keeps its
requests, and a request links to the action it started under.

Typed text and anything shaped like a secret are hidden, as everywhere in the dashboard.

## The time axis

The [Timeline](./evidence#one-execution-diagnosis-first)'s axis sits on top, over the whole test: the page's
screencast in its Screen lane, then the calls, steps, pages, network, console, output and dialogs. For a failed
execution it marks the failure and counts every time from it (`t-2.5s`); for one that passed, it counts from the test's
start (`t+0`), and the action list does the same.

- **What the trace adds:** the **Pages** lane marks each page's navigations, the pages opened and closed and the
  downloads; the **Output** lane what the test wrote to stdout and stderr; the **Dialogs** lane the trace's dialogs
  when the capture fixtures recorded none. A tick inside a step's bar marks each try of its call that did not succeed
  before it tried again. The trace's times are placed on the execution's clock, so a frame, a navigation and a step
  that happened together line up.
- **Selecting from the axis:** each step is joined to the trace action it ran as, by its title, its call site and when
  it started, so a step's mark selects its own action, even in a loop. Any other mark, or a frame of the Screen lane,
  selects the action whose page shows at that moment, and a request, a console entry or a line of output opens the tab
  that lists it, whole.
- **Previewing from the axis:** with the pointer on a mark, **Page** previews the page of its action, or the page as
  last captured at its moment. The selected action's mark is outlined.
- **Resources:** when the run sampled its workers, **Resources** adds the CPU, memory and open pages of the worker that
  ran the test under the lanes, as on the Timeline.
- **Zooming:** drag across the axis to zoom in, and double-click it to see the whole test again. While it is zoomed,
  **Console** and **Network** can keep what happened in that span (**In the range shown**).

## Links to a moment

The address holds what the view shows: the selected action, the moment and view of its page and the details tab
(`/test-run-cases/42/trace?action=call@13&phase=before&view=aria&tab=network`). It follows the selection, so a link
you copy opens the view as you left it. An action's id names it for as long as the trace is kept.

[Open trace](./evidence#trace-viewer) opens on the **Source**, **Network** or **Console** details when that tab
shows on the evidence card.

## Playwright trace viewer

The menu beside **Open trace** keeps **Open in Playwright's trace viewer**, and the trace view's header links to it too:
[your instance serves it](./evidence#trace-viewer). **Download** saves the whole trace, which Playwright's own tools
open (`npx playwright show-trace trace.zip`).

## Try it in the demo

<DemoExamples />

## Related

- [Failure evidence](./evidence): the execution's evidence card, which opens the trace view
- [Local traces](./local-traces): files, running tests
- [Capture fixtures](/guide/capture-fixtures): the console, network and page state the evidence card adds to a trace

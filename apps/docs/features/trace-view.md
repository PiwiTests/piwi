---
title: Trace view
description: "Read a failed Playwright test's trace in the dashboard: every action, the page before and after each one, and what each call did."
lang: en-US
---

# Trace view

<Needs reporter />

The trace view reads one execution's Playwright trace: every action the test ran, the page before and after each one,
and what each call did. **Open trace**, atop the [evidence card](./evidence), opens it at
`/test-run-cases/:id/trace`. The **Screen** tab's list of traces also opens it, beside **Download**. An execution has a
trace when Playwright kept one (`trace: 'retain-on-failure'` or `'on-first-retry'`, see
[the reporter's configuration](/guide/reporter#basic-configuration)). The trace stays on your server, and the page reads
it through the dashboard's own routes.

<figure>
  <img src="/screenshots/trace-view.png" alt="The trace view of a failing checkout test: the time axis with the page's screencast, the action list with the failing click selected, the page after the click with its disabled Confirming total button, and the click's call with its timeout and call log">
  <figcaption>The trace view opens on the first action that failed: the page after it, and the call that timed out.</figcaption>
</figure>

## The actions

The list holds every action of the trace in the order they ran, each under the step, hook or fixture it ran in, with its
duration. A red dot marks an action that failed. The view opens on the first action that failed, whose error is the
one Playwright reports for the test.

- **Filter actions** keeps the actions whose title holds the text, case and accents ignored, with the steps they ran in.
- **The arrow keys** move through the list once it has focus; **Home** and **End** go to its first and last action.
- **The arrows beside the count** ("Failure 1 of 2") go to the previous or next failed action, so after a failed soft
  assertion, the error that ended the test is one step away.

## The page

**Page** shows the selected action's page as the trace captured it, in one of these views:

- **DOM**: the page itself, rendered read-only, with its stylesheets and images from the trace and nothing of the
  page's own scripts run.
- **Screenshot**: the screenshot the trace took; **View larger**, or a click on it, opens it larger.
- **Accessibility tree**: the page's ARIA snapshot, to read or copy (**Copy tree**).

The screenshots and the trees are in a trace recorded with `snapshots.screen` and `snapshots.aria` (see
[trace snapshots](/operate/storage#trace-snapshots)). A view the trace holds nothing for is not offered.

**Before**, **Action** and **After** choose the moment: before the action, at its input (an action on an element: a
click, a fill, a hover, a check), or after it. A moment the selected action has nothing of is off: the view shows the
nearest moment it has, and comes back to the one you chose on the next action that has it. The DOM is rendered before
and after an action; its page at the input shows as its screenshot and tree.

- **Pick a locator** opens the snapshot picker on the DOM shown: click an element to get the locators that target
  it.
- **Open in a new tab** opens the page or the screenshot alone.

## The call

**Call** shows the selected action's title, when it started (from the failure, `t-2.5s`, as the time axis counts)
and its duration. Below them:

- the first line of its error;
- an assertion's matcher, locator, expected and received values;
- for any other call, its parameters;
- what it returned;
- its call log.

Typed text and anything shaped like a secret are hidden, as everywhere in the dashboard.

## The time axis

For a failed execution, the [Timeline](./evidence#one-execution-diagnosis-first)'s axis sits on top, over the whole test: the page's
screencast in its Screen lane, then the calls, steps, network, console and dialogs.

- **Selecting from the axis:** each step is joined to the trace action it ran as, by its title, its call site and when
  it started, so a step's mark selects its own action, even in a loop. A request, a console entry or a frame of the
  Screen lane selects the action running at that moment.
- **Showing the selection:** the selected action's mark is outlined on the axis.
- **Zooming:** drag across the axis to zoom in, and double-click it to see the whole test again.

## Playwright trace viewer

The menu beside **Open trace** keeps **Open in Playwright's trace viewer**, and the trace view's header links to it too:
[your instance serves it](./evidence#trace-viewer). **Download** saves the whole trace, which Playwright's own tools
open (`npx playwright show-trace trace.zip`).

## Related

- [Failure evidence](./evidence): the execution's evidence card, which opens the trace view
- [Capture fixtures](/guide/capture-fixtures): the console, network and page state the evidence card adds to a trace

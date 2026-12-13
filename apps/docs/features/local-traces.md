---
title: Local traces
description: "Open a Playwright trace.zip from your machine in the trace view without uploading it, or the trace of a running test as it grows."
lang: en-US
---

# Local traces

Two traces on your machine open in the [trace view](./trace-view) without going to a server first: a trace file,
and the trace of a test the [desktop app](./desktop-runs) runs.

## A trace file

A `trace.zip` from your machine opens without being uploaded: **Open a trace file**,
in the command palette, opens `/trace`, where you drop the file or choose it. Your browser reads it, and the view is the
one a stored trace opens in, with the time axis built from the trace alone when the trace records its test (a trace
a test runner wrote does; one from `context.tracing` alone has no axis).

<figure>
  <img src="/screenshots/local-trace-file.png" alt="A trace file opened from this machine in the trace view: the file name in the header beside Open another and Import into a project, the time axis, the action list, the page after the failing assertion and its call">
  <figcaption>A trace file read in the browser, on its failing assertion, with nothing uploaded.</figcaption>
</figure>

A test writes its trace with `trace: 'on'` or `'retain-on-failure'` in the Playwright config, under `test-results/`.

### What a file alone shows

Everything the trace holds: the actions, the page before, at the input of and after each one, its screenshots and
trees, the call log, the console, the requests with their bodies, the source when the trace embeds it, and the
screencast on the axis when there is one. What Piwi adds from a run is not there: the execution's history, its failure cluster, and the
evidence the [capture fixtures](/guide/capture-fixtures) record outside the trace, such as the backend's logs.

### Keeping it

**Import into a project**, in the header, hands the file to that project's
[import page](/guide/importing-runs#importing-trace-files), which stores it as an execution with its trace.

In the [live demo](/guide/importing-runs#try-it-in-the-demo), a trace imported there opens in the trace view too,
read from your browser's storage.

## A running test

In the desktop app's Local runs tray, **Open in the trace view**, under [Inspect](./desktop-runs#watch) of a worker,
opens the trace view of the test it runs, as far as it ran. The app's server reads the test's own trace, the file
Inspect reads, and the view reads it again every two seconds as it grows: the actions so far, each call's log, error
and arguments, the events and the requests. The page at each call is Inspect's, cleaned as Inspect cleans it, so
Inspect stays open on the worker while the view shows. The screenshots, trees, screencast and response bodies wait for
the stored trace, once the test ends. When the test ends, the view keeps what it last read; a trace past 96 MB so far
opens in Playwright's trace viewer instead (**Open the trace so far**).

On a live run's page, **Open in the trace view**, under [Inspect](./live-inspect) in a worker's lane panel, opens the
same view of the test that worker runs, keeping Inspect open on it. The worker sends the lines of its test's trace
while Inspect is open, [cleaned as its pages are](./live-inspect#what-is-sent-and-what-is-not), and the dashboard
builds the view from them, in memory, until the test ends or no one has Inspect open on it. They hold no page,
screenshot, tree or screencast frame; the text each call typed, a header or cookie that holds a credential and every
cookie's value go hidden. Past 16 MB of them, the view keeps what came and says why. When the test ends, the view
keeps the actions it read and the details it opened. A reporter older than this feature sends none, and the view says
so.

## Open the trace so far

**Open the trace so far** opens Playwright's trace viewer on the running test's trace up to now, on the machine the
run runs on, with a reporter newer than 0.68.0, while the worker runs a test: beside **Watch** in the VS Code panel
(**Piwi: Open the trace so far**), in the JetBrains **Worker** tab, and in a watched page's head in the Runs window
and the tray. The editor service or the desktop app's server asks the worker where its trace grows,
checks that file, and starts the viewer with your project's own Playwright; the path never leaves it, and each tool
hears why when the viewer does not start. Playwright 1.59 to 1.66 shows the trace as it stood when it opened: close
it and choose the button again for what came since.

It shows only where it can open: the machine has a display (on Linux, `DISPLAY` or `WAYLAND_DISPLAY` set), the tool
knows the run's folder, and a Runs window reaches the hub without a forwarded port. The attempt must be traced, from
its first browser context: `trace: 'on'` or `'retain-on-failure'` (`wrapConfig`'s default) traces every attempt,
`'on-first-retry'` and `'on-all-retries'` a retry alone.

## Try it in the demo

<DemoExamples />

## Related

- [Trace view](./trace-view): what each part of the view shows
- [Importing runs](/guide/importing-runs): keeping traces and blob reports in a project
- [Desktop runs](./desktop-runs): the Local runs tray, its Inspect and **Open the trace so far**

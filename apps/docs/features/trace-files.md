---
title: Trace files
description: "Open a Playwright trace.zip from your machine in the trace view: read in your browser, nothing uploaded, and imported into a project when you want to keep it."
lang: en-US
---

# Trace files

A `trace.zip` from your machine opens in the [trace view](./trace-view) without being uploaded: **Open a trace file**,
in the command palette, opens `/trace`, where you drop the file or choose it. Your browser reads it, and the view is the
one a stored trace opens in, with the time axis built from the trace alone.

A test writes its trace with `trace: 'on'` or `'retain-on-failure'` in the Playwright config, under `test-results/`.

## What a file alone shows

Everything the trace holds: the actions, the page before, at the input of and after each one, its screenshots and
trees, the call log, the console, the requests with their bodies, the source when the trace embeds it, and the
screencast on the axis. What Piwi adds from a run is not there: the execution's history, its failure cluster, and the
evidence the [capture fixtures](/guide/capture-fixtures) record outside the trace, such as the backend's logs.

## Keeping it

**Import into a project**, in the header, hands the file to that project's
[import page](/guide/importing-runs#importing-trace-files), which stores it as an execution with its trace.

In the [live demo](/guide/importing-runs#trying-it-in-the-demo), a trace imported there opens in the trace view too,
read from your browser's storage.

## Related

- [Trace view](./trace-view): what each part of the view shows
- [Importing runs](/guide/importing-runs): keeping traces and blob reports in a project

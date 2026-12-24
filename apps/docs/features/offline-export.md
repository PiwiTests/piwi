---
title: Offline export
description: "Export a failing execution, a whole failure cluster or a whole run as HTML, ZIP, PDF, Markdown or JSON that opens with no network and no Piwi server, plus a Perfetto trace of a run."
lang: en-US
---

# Offline export

<Needs reporter />

An investigation is only useful while someone can open it. Piwi can write a failing execution, a
whole failure cluster or a whole run to a file that opens with **no network and no Piwi server** — for a ticket
attachment, a mail to someone without an account, or an archive that outlives your retention window.

The **Export** button sits on a test-case execution (`/test-run-cases/:id`), on a failure cluster
(`/failure-clusters/:id`) and on a run (`/test-runs/:id`). A run and an execution also offer a **Perfetto trace**
(see [below](#perfetto-trace)).

## Formats

| Format | What you get |
|--------|--------------|
| **HTML** | One file. Screenshots and video are embedded as `data:` URIs; error, steps, console, what the test wrote to stdout and stderr, network, ARIA snapshot, test source and the AI diagnosis are all inline. Double-click it. |
| **ZIP** | `report.html` plus the raw artifacts on disk — full-size video, reconstructed `trace.zip` archives each with its [trace view](#reading-an-exported-trace), console and network logs, `stdout.txt` and `stderr.txt` — and `data.json` with everything the report shows, machine-readable. |
| **PDF** | A formatted document generated directly — no browser print dialog, so it is identical on the web app, the desktop app and the demo. Screenshots embed; video and trace archives can't live in a PDF, so they're listed as omitted (use ZIP to keep them). |
| **Markdown / JSON** | Text only, for pasting into an issue or feeding an agent. |

A cluster export carries the most recent failing execution of each affected test.

A run export opens on the run: its status, branch, commit and CI build, its tests as a bar split by outcome, its
failures grouped by root cause (each failure cluster, then the failures no cluster holds), its flaky tests, its ten
slowest tests and every test result, by file. Its failing executions follow in detail, the largest group first.

The HTML and PDF reports read the same way. They open on a header colored by the outcome, with the test's full name
(describe blocks, then title), its location and Piwi's one-line reading of the failure, then the execution's figures and
its run: branch, commit, CI build and the run's tests as a bar split by outcome. The error follows with its expected
and received values colored and the call log faded, then the call stack with the failing line marked, and the steps
on the test's timeline, a failed step in red. A cluster export opens on the cluster's state and a bar per recent run.
Dates are in UTC.

## Replay the failure in a browser

A failed execution's **Export** also offers **Bug report (.piwibug)**: the failure as the
[bug report file](/reference/bug-report-file) Piwi Picker writes, to play in your own browser with
[Replay](./replay-a-bug-report#a-report-made-from-a-test-run). It holds the test's steps up to the failure, the failing
assertion with its expected and received values, the failed requests, the console's errors and the failure
screenshot. The line under it counts the steps, those done by hand and the calls of the test the steps leave out; the
button's tooltip names those calls. **Steps (steps.json)**, under **Copy to clipboard**, copies the steps alone, to
paste into Replay.

<figure>
  <img src="/screenshots/execution-replay-export.png" alt="A failed execution's Export menu: downloads as HTML, ZIP, PDF, Markdown or JSON, the bug report to replay in a browser with its 6 steps, a Perfetto trace, and the report or the steps to copy">
  <figcaption>The Export menu of a failed execution: its steps as a bug report to replay.</figcaption>
</figure>

## What an export leaves out, and why it tells you

Exports are bounded so one download cannot exhaust the server:

| Variable | Default | Bounds |
|---|---|---|
| `PIWI_EXPORT_MAX_INLINE_BYTES` | 8 MB | What a single HTML file will embed as a `data:` URI. Larger files stay out of the one-file HTML; the ZIP still carries them at full size. |
| `PIWI_EXPORT_MAX_BYTES` | 500 MB | The whole export. Evidence is added in order — each execution's attachments, then its trace archives — and a file that would pass the budget is left out. The archive is built in memory, so this also bounds what one export costs the server. |
| `PIWI_EXPORT_MAX_CASES` | 25 | Executions carrying full evidence in a cluster export (its affected tests) or a run export (its failing tests). The rest are listed by name. |

Anything left out is listed in an **Omitted from this export** table in the report and in the ZIP's
`README.txt` — an export never drops evidence silently. Defaults and tuning:
[Configuration](/reference/configuration#offline-export).

## Opening a hostile report safely

The exported HTML carries a restrictive `Content-Security-Policy` and escapes every value that came
from a test run, so a report is safe to open even when the failure it describes involved hostile page
content.

## Reading an exported trace

Beside each `trace.zip` it carries, the ZIP has its [trace view](./trace-view) as one HTML file (`trace.html`),
linked from the report's **Files**: the actions in the order they ran, each with its call (arguments, assertion,
error, call log) and its page before, at its input and after it, rendered from the trace in a sandboxed frame. It
opens in any browser with no network and runs no script of its own. The screencast and the requests stay in the
archive: `npx playwright show-trace trace.zip` opens it, or [Open a trace file](./local-traces#a-trace-file) on any
Piwi instance. A file carries about 24 MB of pages at most, the failing actions' first; a page past that is named as left
out. It shows the first 40 lines of each call log and the first 10,000 actions, and counts against the export's size
cap: a page that does not fit is listed under what the export left out.

## Perfetto trace

A run and an execution also export as a **Perfetto trace** — a [Trace Event Format](https://perfetto.dev/docs/getting-started/other-formats) JSON file that opens the run on a timeline in
[ui.perfetto.dev](https://ui.perfetto.dev) or Chrome's `chrome://tracing`, with no Piwi server needed.

The file lays the run out the way it ran: **one process per shard, one thread per worker**, under a **Run** thread for
its global setup, tests and global teardown and one for the [steps named in them](./setup-teardown-time). Each
execution is a slice on its worker's thread, with its hooks, fixtures and steps nested underneath by
start time, and a slice colored by outcome (green passed, red failed). A failing execution adds an
instant marker at the moment it failed. Every slice carries its details in the event arguments —
source location, step params, tags, locks, annotations, status, error message, and links back to the
execution and its attachments on the dashboard.

Open it by dragging the downloaded `.json` onto [ui.perfetto.dev](https://ui.perfetto.dev), or use
**Open trace file** there. Timestamps are relative to the first event, so a run always starts at zero.

The trace **does not embed the attachments themselves** — screenshots, video and trace archives are
referenced by their dashboard URL, so following those links needs the Piwi instance the run came from.
For a self-contained snapshot of one failure, use the HTML or ZIP export above.

## Related
- [Share links](./share-links) — the live counterpart: a revocable read-only URL instead of a file
- [Failure evidence](./evidence) — what the export is a snapshot of
- [AI diagnosis](./ai-diagnosis): cluster exports carry the diagnosis too
- [Storage & retention](/operate/storage#data-retention): retention, and why an export outlives it

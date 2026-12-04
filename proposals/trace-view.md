# Trace view: replacing the Playwright trace viewer in Piwi

Piwi stores every trace, but reading one in full still means opening Playwright's trace viewer, which Piwi serves at
`/trace-viewer/`. This plan builds Piwi's own **trace view**, reaches parity with the trace viewer feature by feature,
adds what a viewer limited to one trace cannot do, and then retires the bundled viewer.

The trace view is a **new tool beside the Timeline, not a replacement for it**. It replaces Playwright's trace viewer.
The Timeline tab stays the summary of an execution, and the two share their components and their list of actions
(section 6.3).

**Status.** Proposed 2026-12-01, revised 2026-12-02, 2026-12-03 and 2026-12-04. Built: the three defects and the
format watch of Phase 0. B1 reads a 1.63+ trace's `src/` entries into the full call stack, B2 renders each iframe's own
snapshot inside its page (the read-only and picker frames, and the demo), B3 names an action by its recorded title, and
F1 lists every part of a trace as read or ignored (`TRACE_FORMAT`), checked against a trace recorded with the
workspace's Playwright. That trace showed that from Playwright 1.65 a library call shares the id of the runner action it
ran for: the parser links the two, and every lookup of the action that captured the page takes the library call. B2
also renders child frames in live **Inspect** (the instance's and the desktop app's, each frame's snapshot of the same
moment or its last before it) and writes them inside their `<iframe>` in the AI context's DOM section; in the snapshot
picker, the pointer inside a frame outlines the frame, a note says a click picks it, and a click does. Built of Phase 1: T1, the trace model (section 6.1) with its two routes, `trace-model` and `trace-action`, and the
demo's handlers; G1 was already built before this plan (the reporter's and the parser's `pageerror` entries, shown as a
page error, cited by a clue). G2: the facts of an action's call log (`callLogFacts`: for a call that failed, the
element's last state and the value an assertion received; the element it resolved to, the retries, what took its pointer
events, the states it waited for), in `trace-action` and, when both attempts kept a trace (`trace: 'on'`), in the
Attempts tab's comparison of the action that failed with the same action on the pass, which the demo shows on the
discount test's newest flaky run. G6: `trace-action` also returns what a call returned, as the trace viewer prints it,
an assertion's matcher with what it expected and received, and the names of the attachments an action made; what a call
read from a field that holds a secret is hidden whole, and the values the trace's secret fields held are hidden in every
text the model and the details show. G9: `trace-action` returns the stack of every action, each frame with its source
when the trace embeds it, and the model gives a library trace's actions, which record no stack inline, their call site
from the `.stacks` file. G8 and G7: the trace model's events also list what the test wrote to stdout and stderr, each
dialog and download, and each page opened or closed, and its pages name their opener and when they were closed; the
Timeline reads them since T13. G12: the model's contexts give the browser, the platform and how the page was
emulated (viewport, scale, touch, locale, time zone, geolocation, color scheme, reduced motion, forced colors, contrast,
user agent), and the model the test's timeout, for the Metadata tab; a trace imported without the reporter stores the
same options. Phase 1 is built. Built of Phase 2: T11, the Timeline card's parts the trace view will mount: its time
axis (`TimelineAxis`), its list with the page each row shows (`TimelineStepList`), and the clock's pure helpers
(`timeline-axis.ts`). The other panes already take what they show as props (the console's entries, the call stack's
frames, the network list's requests); the props that scope them to a selection move to T5, which builds that selection.
T12: one function joins an execution's steps to its trace's actions by title, call site and start time
(`joinStepsToActions`, `shared/step-action-join.ts`); each Timeline step carries the id of its action and takes that
action's call stack, so each iteration of a loop names its own method and callers, and the trace view will read the same
join. T2: the trace view reads a trace through one interface (`TraceSource`, `app/utils/trace-source.ts`); its stored
implementation reads an execution's routes, the model once, and asks the snapshot routes for a moment exactly
(`exact=1`), so a page is that moment's or none, never the failure-time page, the demo's authored page or the ARIA tree
in its place. T3: the trace view page (`/test-run-cases/:id/trace`): the actions as a tree with their durations and
failures, a text filter, the arrow keys and the previous and next failed action; the page before or after the selected
action; its call (parameters, return value, assertion, error, call log); and, for a failed execution, the Timeline's
axis over the whole test, whose marks select their action. R1: **Open trace** opens it, and its menu keeps Playwright's
trace viewer. T4: the page pane shows the selected action's page as its screenshot, its DOM or its accessibility tree,
before it, at its input or after it; the trace's captures at an input are kept apart from the page after the action
(`has.aria`, `has.screen`, `trace-snapshot?phase=action`). **Pick a locator** opens the snapshot picker on the DOM
shown, **Open in a new tab** opens the page or the screenshot alone, and the moment control is live **Inspect**'s
(`SnapshotMomentControl`). The execution's video is one more view, seeked to where the action started or ended on the
Video tab's clock (`videoTimingMap`), and says when the moment falls outside it. G3: the DOM routes render an action's
page at its input (`phase=action`, the trace's `action@` or, before 1.63, `input@` snapshot), so every view of the pane
has all three moments. T5: the details under the page follow the selection in tabs: **Call**, **Log** (the call log
under its facts), **Console** (messages, page errors and the test's output, from the trace model), **Network**,
**Source** (the action's stack), **Attachments** (what it attached, opened from the execution's files) and
**Metadata** (the trace's Playwright, browser, platform, timeout, emulation and counts). **Console** and **Network** keep
the whole trace, what happened during the action, or what happened in the range the axis is zoomed on; the network
list shades the action's span, placed by the `trace-network` route's `origin`. T6: the address holds the selection
(`?action=&phase=&view=&tab=`, `app/utils/trace-view-url.ts`) and follows it; each Timeline step joined to an action
opens the trace view at it, and **Open trace** opens on the details tab matching the evidence card's (Source, Network,
Console). Clues, citations and share links naming an action are X16's. T7: an execution that passed has its trace
view and its axis too, every time counted from the test's start, with no failure marked. G5: the trace model lists
the attachments each action made; the list marks them, and **Attachments** shows an action's with those of the steps
under it, an image or a short text in place and a screenshot assertion's images compared (diff, side by side, slider),
read from the execution's files, else from the trace: `trace-attachment` serves a body the trace keeps
(`attachments/<sha1>`, which the model lists as `sha1`), a raster image as itself, a text as `text/plain`, anything else
as a download, 32 MB at most; one the trace alone keeps says so. Per step, attachments are read from the trace only
(decision of 2026-12-04). G10: at an action's input, the screenshot boxes the element it acted on and dots
the point it clicked, from the trace's `input` event (Playwright 1.63 and later); the Timeline's screencast frames, which
open without the trace model, carry neither; in the DOM, a box marks the element an action acted on. The page pane
previews the page of the action under the pointer, in the list or on the axis, without changing the selection, and the
axis offers the worker's **Resources** rows as the Timeline does. The model gives each action's address at the moments
it captured its page (`urls`) and each page's browser context (`pages[].context`); the page pane shows the address and,
in a trace of several pages, the pages open at that moment by context, the action's own marked. Built of Phase 2b: G15,
the console's messages, the page errors and the requests name their page, and **Console** and **Network** narrow to one
page in a trace of several; G16, the time of each line of a call log (`logAt`), shown in **Log** from the action's
start, and the moments a call tried again (`retriedAt`), ticks inside its step's bar; G17, each page's navigations (the
document requests of its main frame, with their status) as events of the model, which the page's address at a moment
reads too; T13, the trace's moments on the axis of the Timeline and of the trace view, placed on the execution's clock
by one shift (`traceShift`): a **Pages** lane (opened, navigated, downloaded, closed), an **Output** lane (stdout and
stderr) and the trace's dialogs where the reporter recorded none, each mark of the Timeline opening the trace view at its
moment; T14, every mark of the trace view's axis previews a page, its action's or the one running then. Built of Phase
3: G4, the `trace-network` route tags each request the test's own route fulfilled, continued or aborted (`route`) and
each of its API client (`api`), and joins the backend logs and spans the capture fixtures recorded for the same request
(method, stored address and the start both read from Playwright's wall time); the request list filters by text and type, sorts by any column, and its
drawer copies a request as cURL, `fetch` or Playwright from the masked values and shows the backend's logs and spans
(`RequestBackendEvidence`, shared with the captured list); G14, a WebSocket's messages (the first 200, masked and cut),
ticked on its bar and listed in a **Messages** section of its drawer; X6, the action each request started under (by its
page and time, `requestActions`), linked from the drawer, and a **Started by this action** filter; X8, **HAR** downloads
the list as a HAR 1.2 file, masked, with no response body; the messages of a trace's first 20 WebSockets are read,
each file up to 2 MiB. The clue `request-answered-by-route` names a request no
server answered (the reporter's `fulfilled`: the test's route, a cache or a service worker) before the failure, and a
5xx answered that way is this clue, not a failed request. Built of Phase 4: G11, the details' **Locator** tab: the
action's own locator, or one typed there, is counted, outlined and listed on the DOM the page pane shows, at any of its
moments, with the chosen match's accessibility snapshot as `ariaSnapshot()` writes it, and the address keeps it
(`locator=`). The frame of `mode=locate` matches with Piwi Picker's engine, moved into its own package
(`@piwitests/locator-engine`) and bundled into the frame. G13: a canvas in a rendered page is drawn from the
screencast frame of its page shown nearest the snapshot, cropped to where Playwright recorded the canvas (shifted
through the frames it sits in) over a checkerboard, chosen and drawn as the trace viewer does; unlike the viewer, Piwi
sets no title on the canvas, since a locator would read it. The server and the demo inline that frame, and every frame
mode draws it. F2: `tests/trace-fidelity.spec.ts` opens every moment of
five fixture traces (1.60 to 1.65) in the bundled trace viewer and in Piwi's DOM view, each without its own marks, and
holds the two to 0.2% of differing pixels; it found a child frame's own scroll unapplied, which a child frame now
applies itself. Phase 4 is built. Built of Phase 5: T8, a trace file opened at `/trace` is read in the browser and
shown in the trace view, nothing uploaded, with **Import into a project** to keep it; one archive reader
(`app/utils/trace-archive.ts`) serves it and the demo, which opens a trace imported into it, and the snapshot inliner
(`snapshot-assets.ts`) runs in the browser too. T9, for the desktop app: **Open in the trace view**, under Inspect of a
lane of the Local runs tray, opens the trace view of the running test, its model and each action's details built by
the app's server from the test's own growing trace (`desktop-lane-trace.ts`) and read again as it grows, its pages
Inspect's; the screenshots, trees, screencast and response bodies wait for the stored trace. On an instance's run
page, the same button opens it in place of the run page: while Inspect is open, the reporter sends the test's trace lines over the
live view (`trace-lines`, cleaned as Inspect's pages are, 16 MB a test), and the instance builds the view from them in
memory with the desktop app's builders (`running-trace.ts`, `live-trace-lines.ts`). T10: a ZIP export
carries each trace's trace view beside its archive, one HTML file that opens with no network and runs no script of
its own (`trace-page.ts`): the actions, each call, and the page at each moment in a sandboxed frame; the screencast
and the requests stay in the archive. Phase 5 is built. Built on 2026-12-04: the action list folds an action's children
(the before and after hooks folded at first, unless one failed), a folded action showing its own time beside its
duration; the panes resize by their handles (the list's width, the page's height), and from `lg` up the view fills the
panel, each pane scrolling inside it; and the views open on the error that ended the test, not on a soft assertion that
failed before it (`failingStepIndex` in core, `failingActionId` in the trace model), the soft one a step away; a test
whose last failure is a soft assertion given its own message (`expect.soft(value, 'message')`, titled by the message
alone) opens on it, as on one that stopped the test. Phase 6
is R1 alone: the bundled trace viewer stays as a fallback (section 9). To build: the items of section 8 not built yet,
X14 as a clue rule among them; X2 is dropped. Supersedes the plan of 2026-11-24 (_Trace evidence: closing the gaps_): its items keep their identifiers (B1,
B2, G1 to G13) and new ones are added. The revision of 2026-12-02 states what happens to the Timeline (section 6.3),
measures parity on the trace view page (sections 5 and 9), gives the Timeline and the trace view one action list (T12),
adds the items built on the rest of Piwi's data (X10 to X16) and records four decisions (section 14); that of
2026-12-03 adds Phase 2b, what the trace records with a time and no view shows yet on the axis (G15 to G17, T13, T14),
and X17; that of 2026-12-04 records the six decisions left open (section 14) and brings section 5 to the trace view
page as it is. The defects'
issues: B1 [#1727](https://github.com/PiwiTests/piwi/issues/1727), B2
[#1728](https://github.com/PiwiTests/piwi/issues/1728), B3 [#1729](https://github.com/PiwiTests/piwi/issues/1729).

Terms, each used with one meaning below:

- **Trace viewer**: Playwright's tool (`npx playwright show-trace`, `trace.playwright.dev`, the copy Piwi serves).
- **Trace view**: Piwi's own page showing one trace (`/test-run-cases/:id/trace`).
- **Action**: one call recorded in a trace (`before` and `after` events sharing a `callId`). A **step** is the same
  call as the reporter records it. A test-runner trace holds both levels: the runner's action (`class: 'Test'`) and
  the browser-side call it made (`Frame.click`).
- **Snapshot phase**: one of the three points of an action at which Playwright snapshots the page: `before`, `action`
  (the instant of the input, such as the click itself) and `after`.
- **Call log**: the lines Playwright writes about a call while it runs (`waiting for locator(...)`, `retrying click
  action, attempt #3`).
- **Trace model**: the data structure listing what one trace holds (pages, actions, events), built from the trace
  alone.
- **Trace source**: where a trace view reads its trace: a stored trace, a running test, or a local file.
- **Fixture-less run**: a run reported without Piwi's capture fixtures; Piwi recovers console, network and ARIA
  evidence from the trace.

## 1. Corrections to the first version

1. **WebSocket messages are recorded.** The first version said a trace holds only the upgrade request. Wrong: the
   request's `response.content._file` names a JSONL resource with one line per message (`type` send or receive,
   `time`, `opcode`, `data`), and the trace viewer shows it in a **Messages** tab. New item G14.
2. **Route markers confirmed** from the trace viewer's code: `_wasAborted`, `_wasContinued`, `_wasFulfilled`, and
   `_apiRequestRef` for a request sent through `APIRequestContext`. The viewer shows them in a **Route** column. G4 is
   updated.
3. **Before, action and after already exist for a running test.** The live view's **Inspect** (`LaneInspect.vue`,
   `app/utils/live-inspect.ts`) lists the calls of a running test and shows the page at the three snapshot phases,
   with the picker. G3 becomes: use the same components for a stored trace.
4. **One more defect** found while testing the parser on 1.63 and 1.64 traces: B3, action names.

## 2. Why replace the trace viewer

- **It shows the trace unmasked.** Piwi masks sensitive headers, token-shaped strings and password fields in its own
  views (`maskHeaders`, `maskBodyText`, `PASSWORD_MASK`). The trace viewer reads the raw archive.
- **It knows one trace.** No history, no other attempt, no last green run, no backend logs, no worker resources, no
  clues, no cluster. Piwi holds all of these and cannot show them next to a snapshot today.
- **It costs a full archive per opening.** A stored trace is a slim archive plus a shared resource pool; opening the
  viewer rebuilds the whole ZIP (`reconstructTraceZip`), which the browser then downloads and parses.
- **It cannot be linked into.** No URL names an action, a snapshot phase or a request. A clue, a comment or an issue
  cannot point at a moment of the test.
- **Three places depend on it**: the dashboard (`/trace-viewer/`), the editor service (`show-trace` for a running
  test, `packages/editor/src/trace-viewer.ts`) and the offline export, which tells the reader to open
  `trace.playwright.dev` (the roadmap's _Self-sufficient trace archives_ item). The demo cannot open a trace imported
  into it at all (`useTraceLinks.ts`, `viewUnavailable`).
- **Format changes arrive unnoticed.** Two of the defects below (B1, B3) come from a trace format change that no test
  caught, because Piwi's tests read fixtures recorded once.

## 3. Method

- **Trace content**: event inventory of the three test fixtures (1.60, 1.63, 1.63 with aria and screen snapshots), a
  demo trace, and two traces recorded for this plan with **Playwright 1.64.1** covering an iframe, a dialog, a
  download, a popup, a mocked route, an API request, a WebSocket, attachments inside steps, a soft assertion,
  `page.clock`, test output, an uncaught page error and return values.
- **Trace viewer features**: read from the viewer bundled in `playwright-core` 1.64.1
  (`lib/vite/traceViewer/assets/defaultSettingsView-*.js`): its tabs, settings, columns, filters, menus and empty
  states. Section 5 lists all of them.
- **Piwi**: the trace parser and readers (`trace-events.ts`, `trace-evidence.ts`, `trace-insights.ts`,
  `trace-fallback-evidence.ts`, `trace-blobs.ts`, `dom-snapshot-render.ts`), the evidence components, the live
  **Inspect**, the demo's readers, the reporter's capture fixtures.
- **Defects reproduced** by running Piwi's own functions on the recorded traces with Vitest, outside the repository.
- **GitHub issues** of `PiwiTests/piwi` searched: no issue covers a finding below.

## 4. Defects in what exists today

### B1. Full stack shows no source for Playwright 1.63+ traces

- **Issue**: [#1727](https://github.com/PiwiTests/piwi/issues/1727); its fix commit ends with `Fixes #1727`.
- **Cause**: sources are now stored at `src/<sha1(absolute path)>.<ext>`. `buildTraceCallStack`
  (`server/utils/trace-insights.ts:140`) probes `resources/src@<sha1>.txt` only. Ingestion keeps the `src/` entries in
  the slim archive, but no reader looks there.
- **Proof**: on the 1.64 trace, `hasSources: false` and `source: null` on every frame; on the older demo trace, 3
  frames out of 3 have their source.
- **Fix**: `readTraceBundle` packs `src/` entries; one shared source reader tries `src/<sha1>.` (by prefix, so the
  extension rule does not matter) then `resources/src@<sha1>.txt`; the demo (`app/demo/api/trace-insights.ts`) uses
  the same reader. Unit test with both layouts; E2E assertion on `trace-aria-screen-1.63.zip`, which has a `src/`
  entry.
- **Effort**: S. Commit: `fix(app): read the embedded sources of Playwright 1.63+ traces in the full stack`.

### B2. Iframe content is empty in the DOM view

- **Issue**: [#1728](https://github.com/PiwiTests/piwi/issues/1728); its fix commit ends with `Fixes #1728`.
- **Cause**: Playwright snapshots each frame separately; the parent's `<iframe>` gets `src="/snapshot/<frameId>"`.
  `extractDomSnapshot` renders the main frame only, and the text masking turns the frame id into `[masked-hex]`.
  Rendered on the 1.64 trace: `<iframe src="/snapshot/frame@[masked-hex]"></iframe>`, while the trace holds 33 child
  frame snapshots.
- **Fix**: in `renderSnapshotHtml`, resolve the child snapshot of the same snapshot phase, render it with the same
  function (shared `MAX_RENDER_*` counters, depth limit, cycle guard) and write it as `srcdoc` through
  `snapshotFrameInlineHtml`. `restoreSnapshotState` runs in the child too. The picker refuses a pick inside an iframe
  with a message until it can write a frame chain (`locator('iframe').contentFrame()…`).
- **Security**: a `srcdoc` document is same-origin with its parent: check against _DOM snapshot live state_ in
  `server/utils/AGENTS.md`.
- **Effort**: M. Commit: `fix(app): render iframe content in trace DOM snapshots`.

### B3. Trace-only views name actions by their protocol method

- **Issue**: [#1729](https://github.com/PiwiTests/piwi/issues/1729); its fix commit ends with `Fixes #1729`.
- **Symptom**: the filmstrip captions read `Frame.goto`, `Frame.fill`, `Frame.click` for a 1.63 trace; the failing
  action of a 1.64 trace is named `Test.expect`.
- **Cause**: `TraceAction` has no title. The parser reads `apiName`, which current traces no longer carry, and falls
  back to `class.method`. Runner actions carry a `title` (`Expect "toHaveText"`, `Fulfill request`); most browser-side
  actions carry none, and the trace viewer names them from a table (`Click`, `Fill "{value}"`, `Get text content`).
  Internal actions (`Page.__waitInfo__`, `Page.setNetworkInterceptionPatterns`) are listed like any other.
- **Fix**: read `title`, `group` (`configuration`, `route`) and `subtitle`; name browser-side actions with the method
  table and the label function that already exist for the video marks (`TRACE_METHODS`, `actionLabel` in
  `shared/video-actions.ts`), extended to the methods they lack, never a second table; mark internal actions. Views
  name an action by its runner action's title when it has one.
- **Effort**: S. Commit: `fix(app): name trace actions by their title, not their protocol method`.

### Design question found on the way (not a defect)

A test with a failed **soft assertion** followed by a hard failure: `fatalActionIndex` anchors the trace views on the
soft assertion, since the trace lists it first. The trace view must mark every failed action and let the reader move
between them (T3); whether the anchor should be the error that ended the test is question 6 of section 14.

## 5. Parity with the trace viewer

Every feature of the 1.64.1 trace viewer, and where the **trace view page** stands on 2026-12-04, for any action: a
feature only the Timeline tab or the failing step's evidence has does not count. **Yes**: available. **Part**: partly. The **Item** column names
what built it.

### Opening a trace

| Trace viewer                                    | Trace view page                                            | Item |
| ----------------------------------------------- | ---------------------------------------------------------- | ---- |
| A stored trace                                  | Yes: **Open trace**                                        | T3   |
| A local file, by drag and drop or a file picker | Yes, read in the browser; **Import** keeps it in a project | T8   |
| A running test's trace (live)                   | Yes: the desktop app's lanes and the run page's workers    | T9   |
| Several trace files of one test merged          | Yes (multi-file traces are parsed together)                |      |

### Actions and time

| Trace viewer                                              | Trace view page                                                       | Item   |
| --------------------------------------------------------- | --------------------------------------------------------------------- | ------ |
| Tree of every action with duration and error marks        | Yes, foldable, a folded action's own time shown                       | T1, T3 |
| Attachment mark on the action that attached               | Yes                                                                   | G5     |
| **Filter actions** by text                                | Yes                                                                   | T3     |
| Previous and next action, arrow keys                      | Yes, and the previous and next failed action                          | T3     |
| Screencast strip on a time axis, with hover               | Yes (the axis's **Screen** lane; any mark previews its page)          | T13    |
| Select a time range to filter every tab                   | Yes for **Console** and **Network** (the range the axis is zoomed on) | T5     |
| **Metadata** tab: time, browser, config, viewport, counts | Yes                                                                   | G12    |

### The page

| Trace viewer                                            | Trace view page                                                 | Item |
| ------------------------------------------------------- | --------------------------------------------------------------- | ---- |
| DOM snapshot of any action: **Action / Before / After** | Yes                                                             | G3   |
| Click point and target highlight in the snapshot        | Yes: a box in the DOM; a box and a dot over the screenshot      | G10  |
| Iframe content                                          | Yes, in every view of a page, live **Inspect** included         | B2   |
| Canvas content (**Display canvas content**)             | Yes, from the screencast frame nearest the snapshot             | G13  |
| **Open snapshot in a new tab**                          | Yes                                                             | T4   |
| **Display Aria**: action screenshot and ARIA snapshot   | Yes (Screenshot, Accessibility tree), and the execution's video | T4   |
| **Pick locator**                                        | Yes; inside a frame, the frame is picked                        | T4   |

### Details of the selected action

| Trace viewer                                                                                        | Trace view page                                                                                         | Item       |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------- |
| **Locator** tab: edit a locator, see its matches; ARIA snapshot to copy                             | Yes                                                                                                     | G11        |
| **Call** tab: time, parameters, return value                                                        | Yes, with an assertion's expected and received values                                                   | G6         |
| **Log** tab: the call log                                                                           | Yes, each line timed, under its facts                                                                   | G2, G16    |
| **Errors** tab: every error, with **Copy prompt**                                                   | Part: each action's error in **Call**; every error, the diagnosis and its context on the execution page |            |
| **Console**: messages, page errors, test output, repeats folded                                     | Part: repeats not folded                                                                                | G1, G8, T5 |
| **Network**: text filter; types All, Fetch, HTML, JS, CSS, Font, Image, WS                          | Yes                                                                                                     | G4         |
| Network columns, sortable: Name, Method, Status, Content Type, Duration, Size, Start, Route, Source | Yes                                                                                                     | G4         |
| Request details: Headers, Payload, Response (pretty print), **Messages**                            | Yes                                                                                                     | G14        |
| **Copy as cURL / Fetch / Playwright**                                                               | Yes                                                                                                     | G4         |
| **Source** tab: code at the call site, stack frames, open in VS Code                                | Yes; opens VS Code and JetBrains                                                                        | B1, G9     |
| **Attachments** tab: previews, image comparison (side by side, slider)                              | Yes, per action, from the execution's files or the trace                                                | G5         |
| **Annotations** tab                                                                                 | On the execution page                                                                                   |            |

### Outside the scope

- **UI mode** (list, run and watch tests from the viewer): Piwi's own run tools cover it (editors, Local runs, Piwi
  Runner).
- **Theme, Dock to bottom or right**: Piwi has its own theme and layout switches.

## 6. Architecture

### 6.1 One trace model, built from the trace alone

Today the Timeline is built from the reporter's steps and the trace only enriches it. A trace view must also work
with no reporter data (a local file, an import, a running test). So the model comes from the trace, and reporter data
joins it when the execution has some.

```ts
interface TraceModel {
  // as T1 builds it (`TraceModel`, types/api.ts)
  playwrightVersion?: string;
  sdkLanguage?: string;
  testIdAttribute?: string;
  start: number;
  end: number; // epoch ms
  contexts: Array<{
    origin?: string;
    browser?: string;
    platform?: string;
    title?: string;
    options: Record<string, unknown>;
  }>; // emulation options only (`SHOWN_CONTEXT_OPTIONS`)
  pages: Array<{ id: string; firstSeen: number }>;
  actions: Array<{
    id: string;
    parentId?: string;
    pageId?: string;
    kind: "step" | "hook" | "fixture" | "api" | "expect" | "attach";
    title: string;
    group?: string;
    start: number;
    end?: number;
    error?: string;
    location?: { file: string; line: number; column: number };
    has: {
      log: boolean;
      stack: boolean;
      dom: SnapshotPhase[];
      aria: Array<"before" | "after">;
      screen: Array<"before" | "after">;
    };
    retriedAt?: number[]; // when a try of the call did not succeed (G16)
  }>;
  failingActionId?: string;
  events: Array<{
    kind:
      | "console"
      | "page-error"
      | "stdout"
      | "stderr"
      | "dialog"
      | "download"
      | "page-open"
      | "page-close"
      | "navigation";
    at: number;
    text: string;
    level?: string;
    pageId?: string;
    url?: string;
  }>;
  errors: string[];
  counts: { requests: number; frames: number };
  missing: Array<"snapshots" | "screenshots" | "sources" | "aria">; // what this trace was recorded without
}
```

- **Where**: `buildTraceModel(parsed, { network, stacks, embedsSources })` and `buildTraceActionDetails` in
  `server/utils/trace-model.ts`, node-free, so the server, the demo and the browser run the same code (the rule against
  two implementations). The server keeps the model on the loaded trace (`trace-evidence.ts`).
- **One action per id**: a runner action and the library calls it ran for are one action, as the trace viewer lists
  them: the runner's title, kind, times and location, with the calls' page, call log, error, stack and captures. Its
  id opens the calls' captures (`capturingAction`). A library call with no runner action is listed on its own.
- **Added by the items that read them**: dialogs, downloads and pages opened and closed with their opener (G7),
  `stdout` and `stderr` (G8), an action's return value and attachments (G6), the page and action an error belongs to
  (G1), the page of each console message (G15), each navigation of a page (G17) and when a call retried (G16).
- **Lazy parts**, each its own read: one action's details (parameters, return value, call log, stack with source,
  attachments), a snapshot document, an image, the request list, a body, a WebSocket's messages.
- **Join with reporter data** by action: runner action to reporter step by title, location and order (today's match
  is by `file:line` only, ambiguous in a loop). Joined fields: the step's usual duration, clue marks, backend logs of
  a request, the worker's CPU and memory.
- **One action list per execution (T12).** One function builds the joined list: the trace model's actions with the
  reporter's steps joined in when the execution has a trace, the reporter's steps alone when it has none (passing
  executions under `retain-on-failure`, runs without traces). The Timeline and the trace view both read it, so they
  cannot disagree on an action's name (B3), on which step failed, or on which iteration of a loop a row is.

### 6.2 One set of components, three trace sources

```ts
interface TraceSource {
  model(): Promise<TraceModelResponse>;
  action(id: string): Promise<TraceActionResponse>;
  snapshotDocument(id: string, phase: TraceSnapshotPhase): Promise<SnapshotDocument | null>; // a URL, or inline HTML
  screenshot(id: string, phase: TraceSnapshotPhase): Promise<string | null>; // a URL
  ariaTree(id: string, phase: TraceSnapshotPhase): Promise<string | null>; // ARIA text
  frames(): Promise<TraceFramesResponse>;
  image(name: string): string;
  network(): Promise<TraceNetworkResponse>;
  body(sha1: string): Promise<TraceBodyResponse>;
}
```

T4 added an action's own screenshot and ARIA tree (`trace-snapshot?callId=&kind=&phase=`, at `before`, `action` or
`after`); G3 added the `action` phase to `snapshotDocument`.

| Trace source     | Reads from                                                 | Exists today                  |
| ---------------- | ---------------------------------------------------------- | ----------------------------- |
| **Stored**       | The API routes of `server/api/test-run-cases/[id]/trace-*` | Yes (`storedTraceSource`, T2) |
| **Running test** | The trace lines the server reads or the worker sends       | Built (T9)                    |
| **Local file**   | The ZIP, in the browser, with `app/utils/trace-archive.ts` | Built (T8)                    |

### 6.3 A trace view page, built from the Timeline's parts

- **Route**: `/test-run-cases/:id/trace`. **Open trace** goes there.
- **The Timeline stays.** The trace view replaces Playwright's trace viewer, not the Timeline tab. The two do
  different jobs:

  |                 | Timeline tab (evidence card)                                                 | Trace view (own page)                                               |
  | --------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------- |
  | Job             | Summary of what happened, failure first, next to the clues and the diagnosis | Inspection of any moment of one trace                               |
  | Scope           | The execution's steps; trace detail around the failing step                  | Every action, every snapshot phase, any execution with a trace (T7) |
  | Without a trace | Works, from the reporter's steps                                             | Not available, except for a local file or a running test            |
  | Entry           | Default tab of a failing execution                                           | **Open trace**, a row's _Open in the trace view_, a deep link (T6)  |

  Each Timeline row gains _Open in the trace view_ at the same action and snapshot phase.

- **One component per pane.** The evidence card's Screen, Source, Network and Console tabs and the trace view's
  details tabs show the same things at different scopes. Each pane is one component with two hosts: the evidence card
  passes the failing moment, the trace view passes its selection. T11 extracts them; T5 mounts them and builds no
  second version. The evidence card keeps its tabs, since clues and diagnosis citations point at them, and each tab
  gains _Open in the trace view_ at the same selection (decided, section 14).
- **Layout**: the action list on the left; the page in the center (Screenshot, DOM or Accessibility tree, at a
  snapshot phase); the details tabs under it (Call, Log, Console, Network, Source, Attachments, Metadata); the time
  axis with the Screen lane on top.
- **One selection** (an action, a snapshot phase, or a time) drives every pane, as in the trace viewer.
- **First step, T11**: `FailureTimelineCard.vue` is 2,519 lines. Extract its step list, its time axis and its page
  panel into components both the Timeline tab and the trace view use, before adding anything. The other panes are
  already components (`TraceNetworkList.vue`, `TraceNetworkDrawer.vue`, `TestCaseConsoleCard.vue`,
  `TraceCallStack.vue`, `TestSourceStack.vue`, `TestEvidenceFiles.vue`): T5 makes each take its scope (a moment, an
  action, a time range) as a prop instead of reading the failing step itself.

### 6.4 Rules kept

- **Masking everywhere**: every text a trace view shows (call log, return value, page error, request body, cURL)
  passes through the existing masking, on the server for a stored trace and in the same node-free functions for a
  local file.
- **No script runs in a snapshot**: every snapshot document goes through `snapshotFrameDocument` or
  `snapshotFrameInlineHtml`.
- **Reads go through `trace-evidence.ts`**, one loaded trace shared by the requests of a page.

## 7. Work items

Effort: **S** up to 1 day, **M** 2 to 4 days, **L** 1 to 2 weeks, tests, demo and docs included. Rough, for ordering.

### Phase 0. Correct what exists

| Item | What                                                                                           | Effort |
| ---- | ---------------------------------------------------------------------------------------------- | ------ |
| B1   | Sources of 1.63+ traces                                                                        | S      |
| B2   | Iframe content                                                                                 | M      |
| B3   | Action titles, groups, internal actions                                                        | S      |
| F1   | Trace fixture recorded with the workspace's Playwright, and the format watch test (section 10) | S      |

### Phase 1. The trace model and what Piwi does not read yet

| Item | What                                                                                        | Effort |
| ---- | ------------------------------------------------------------------------------------------- | ------ |
| T1   | `buildTraceModel`, `GET …/trace-model`, `GET …/trace-action?action=`; the demo's handlers   | M      |
| G1   | Uncaught page errors: captured by the reporter, read from the trace, shown, a clue rule     | M      |
| G2   | Call log of every action, with derived facts (retries, intercepting element, waited states) | M      |
| G6   | Return values and assertion details, in the action details                                  | S      |
| G9   | Source and stack of every action                                                            | S      |
| G7   | Dialogs, downloads, pages opened and closed, read from the trace                            | M      |
| G8   | Test output with its timestamps (`stdout`, `stderr` of `test.trace`)                        | S      |
| G12  | Browser context facts for the Metadata tab and for fixture-less runs                        | S      |

Details that changed since the first version:

- **G1**, found already built: the reporter pushes a console entry of type `pageerror` (`capture-fixtures.ts`), the
  parser reads the trace's `event` `pageError` as one, the Console card and the Timeline name it a page error, and a
  clue rule cites an uncaught page error in the failure window (`failure-clues.ts`). The trace model lists it as a
  `page-error` event.
- **G2**: served by `trace-action`, not added to the timeline response. Facts are a pure function with unit tests.
  The Attempts tab compares them between the failing and the passing attempt.
- **G7 and G8** become `events` of the trace model, so the Timeline and the trace view read one list.

### Phase 2. The trace view

| Item | What                                                                                                                       | Effort |
| ---- | -------------------------------------------------------------------------------------------------------------------------- | ------ |
| T11  | Extract the step list, the time axis and the page panel from `FailureTimelineCard.vue`                                     | M      |
| T12  | One action list per execution, read by the Timeline and the trace view (section 6.1)                                       | M      |
| T2   | `TraceSource`, with the stored implementation                                                                              | S      |
| T3   | The page: layout, one selection, action list with text filter, arrow keys, next and previous failed action                 | L      |
| T4   | The page pane: Screenshot, DOM, Accessibility tree at before, action, after; picker; open in a new tab                     | M      |
| G3   | DOM of any action, by reusing Inspect's call and phase model; `phase: 'action'` accepted by the routes                     | S      |
| T5   | Details tabs following the selection: Call, Log, Console, Network, Source, Attachments, Metadata; scope props on the panes | M      |
| T6   | A URL for every state: `?action=<id>&phase=after&tab=network`; clues and share links use it                                | S      |
| T7   | The trace view for any execution that has a trace, passing ones included                                                   | S      |
| G5   | Attachments under the action that made them                                                                                | M      |
| G10  | Click point and target box over screencast frames and screenshots                                                          | S      |

Notes:

- **T4** shares the moment control (`SnapshotMomentControl`) and the snapshot picker with `LaneInspect.vue`; the pane
  stays the trace view's, since a running test's page has no screenshot or tree. `TraceAction` keeps the aria and
  screen `action` phase apart from `after`. Left to build: when the execution kept a video, the page pane offers it
  as one more view, seeked to the selection; the actions are already marked on it (`video-actions.get.ts`).
- **T12** keeps the Timeline working without a trace: its rows come from the reporter's steps alone then, as today.
  With a trace, a Timeline row and a trace view action are the same entry, with the same identifier.
- **T6**: action identifiers (`call@13`) are stable for a stored trace, since a blob is addressed by its content.
- **G5**: prefer the reporter's `TestStep.attachments`; the trace's `after.attachments` serves a local file.

### Phase 2b. One clock for everything recorded

The trace records more moments than Phase 2 places, and Piwi records some of its own. Every timed record goes on the
one time axis the Timeline and the trace view share, and every mark leads to the moment it stands for.

| Item | What                                                                                                                                                                                                                             | Effort |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| G15  | The page of each console message, page error and request (`pageId`, `pageref`); in a trace of several pages, the **Console** and **Network** tabs narrow to one                                                                  | S      |
| G16  | The time of each line of a call log: the **Log** tab gives each line's moment, the axis marks a call's retries inside its bar                                                                                                    | S      |
| G17  | Navigations: each document request of a page's main frame is a `navigation` event, and a page's address between two captures follows it                                                                                          | S      |
| T13  | The trace model's events on the axis of both views: a **Pages** lane (navigations, pages opened and closed, downloads), an **Output** lane (`stdout`, `stderr`), and the trace's dialogs when the capture fixtures recorded none | M      |
| T14  | Every mark of the axis previews the page of the action running at its moment, without changing the selection                                                                                                                     | S      |

- **One clock shift.** The trace's clock is placed on the execution's once, by the timeline (`traceShift`): from a
  step joined to its action (T12), else from the test's start when the trace was recorded apart. The Screen lane, the
  trace's events and the trace view's selection all read it, so a frame, a navigation and a step that happened
  together line up. A retry is placed inside its step's bar, from its offset in the action.
- **One events list.** T13 reads the model's `events`, as G7 and G8 planned: the Timeline gains what it did not read
  yet, and both views show the same marks. Console messages and page errors stay in the **Console** lane, from the
  execution's console (the fixtures', or the trace's for a fixture-less run).
- **Where a mark leads.** In the trace view a mark selects the action running at its moment. In the Timeline tab a mark
  of the **Pages** or **Output** lane opens the trace view there, since no evidence tab lists them.
- **G15 feeds X6**: the action a request started under is found by its page and its time.
- **G17**: the trace has no navigation event. A page's main frame is the frame its captures name main, else the frame
  of its first document request; a request of another frame is an iframe's and is not a navigation.

### Phase 3. Network parity

| Item | What                                                                                                          | Effort |
| ---- | ------------------------------------------------------------------------------------------------------------- | ------ |
| G4   | Route outcome (`fulfilled`, `continued`, `aborted`), API requests, text filter, type filter, sortable columns | M      |
| G4   | **Copy as cURL, fetch, Playwright**, from the masked request                                                  | S      |
| G14  | WebSocket messages: a **Messages** tab, each message on the time axis                                         | S      |
| X6   | The action each request started under (by time and page), shown both ways                                     | S      |
| X8   | Download the requests as a HAR file, masked                                                                   | S      |

- **Clue** from G4: the failing request, or the one the failing assertion waits for, was answered by the test's own
  `page.route`.
- **G4 joins the captured requests.** Backend logs (`serverLogs`) and server spans (`serverTraces`) live on the
  `network_requests` rows the capture fixtures write, and only `TestCaseNetworkRequests.vue` shows them. The request
  list read from the trace (`trace-network.get.ts`, `TraceNetworkList.vue`) carries neither. G4 matches each trace
  request to its captured row (method, URL, start time within a tolerance) so the trace view's Network tab shows
  them under the request.

### Phase 4. Locator tools and snapshot fidelity

| Item | What                                                                                                         | Effort |
| ---- | ------------------------------------------------------------------------------------------------------------ | ------ |
| G11  | Type or edit a locator, see its matches highlighted and counted in the snapshot; ARIA snapshot of an element | L      |
| G13  | Canvas content, cropped from the nearest screencast frame                                                    | M      |
| F2   | Fidelity check against the trace viewer (section 10)                                                         | M      |

- **G11** parses with `@piwitests/core/locator-chain` (the one locator parser) and resolves in the frame script with
  Piwi Picker's engine, which the extension's E2E holds to real Playwright, rather than `picker-dom`'s role computation,
  which knows no hidden elements, `filter`, `and` or `or`. The engine is under the FSL, so it moved into a package of
  its own (`@piwitests/locator-engine`), never into the MIT `picker-dom`. It reads `testIdAttribute` from the trace
  model.

### Phase 5. Every trace source

| Item | What                                                                                                 | Effort |
| ---- | ---------------------------------------------------------------------------------------------------- | ------ |
| T8   | Open a local trace file in the browser, nothing uploaded; **Import into a project** to keep it       | M      |
| T8   | The demo opens a trace imported into it (not possible today)                                         | S      |
| T9   | The trace view on a running test: Inspect's source gains the model's actions, call log and events    | M      |
| T10  | The offline export carries the trace view of its execution (closes _Self-sufficient trace archives_) | M      |

- **T8**: `trace-zip.client.ts` moves from `app/demo/` to a place the app uses too; it reads entries on demand, so
  the archive never sits whole in memory. Snapshots render inline with `snapshotFrameInlineHtml`.

### Phase 6. The bundled trace viewer

R1 is built; the viewer stays as a fallback (section 9).

## 8. Beyond the trace viewer

What Piwi can do because it keeps history and the rest of the evidence. Each item is independent; order by value.

| Item | What                                                                                                             | Effort |
| ---- | ---------------------------------------------------------------------------------------------------------------- | ------ |
| X1   | **Compare two traces action by action**: the failing attempt and a passing one, aligned, first difference marked | L      |
| X2   | **A passing trace to compare with**: dropped on 2026-12-04, X15 compares with a green run without one            | —      |
| X3   | **A locator over time**: evaluate a locator on every snapshot of the test, show when it matched 0, 1 or more     | M      |
| X4   | **Search the whole trace**: actions, call logs, console, request URLs and bodies, text of every snapshot         | M      |
| X5   | **Diff two moments**: what one action changed on the page, as an ARIA diff and a DOM diff                        | M      |
| X7   | **MCP tools and the assistant on a trace**: list actions, read an action, read a snapshot as ARIA, search        | M      |
| X9   | **What this trace was recorded without**, and the option that adds it (`missing` of the model)                   | S      |

- **X1** aligns actions by title and call site, then compares duration, error, call log facts, the ARIA tree at the
  same action, and the requests made under it. The Attempts tab already compares attempts from reporter data; this
  adds the page and the call log. It answers "where did the two executions start to differ".
- **X2**, dropped: `retain-on-failure`, the default `wrapConfig` sets, keeps no passing trace, and recording a trace for
  every test costs CPU (issues `#1112`, `#1266`). X15 compares with a green run from what it already keeps.
- **X3** needs G11. It shows a race at a glance: "the button matched until action 7, then nothing matched".
- **X5** uses `diffAriaSnapshots`, which exists, on the trace's ARIA snapshots when it has them (Playwright 1.63+ with
  `snapshots.aria`). For a trace without them, the ARIA tree has to be computed from the rendered DOM snapshot, in the
  frame, with `picker-dom`'s role computation: new work, included in the estimate. Piwi has no such derivation today.
- **X7**: today the only MCP tool that names a trace is `list_case_traces`, which returns a download path. An agent
  cannot walk a trace without parsing the archive itself.

Already better than the trace viewer today, to keep visible in the trace view: masking, backend logs and server spans
under a captured request (once G4 joins them to the trace's requests), the usual duration of a step, worker CPU and
memory on the time axis, clue marks, open in VS Code and JetBrains.

### 8.1 Built on the rest of Piwi's data

X1 to X9 mostly work inside one trace, or between two traces. Most of what Piwi holds is not in any trace: the
reporter's data of every execution, passing ones included, and what Piwi derives from it (clusters, locator index,
feature graph, coverage, source control). Each item below puts one of those next to an action of the trace view.

| Item | What                                                                                                                    | Effort |
| ---- | ----------------------------------------------------------------------------------------------------------------------- | ------ |
| X10  | **Each action's history**: its duration over the test's recent executions, and how often it was the failing step        | M      |
| X11  | **The same failure across its cluster**: the other executions of the failure cluster, opened at their failing action    | M      |
| X12  | **From the action to the server code**: request, server spans, backend logs, the route's handler file, suspect lines    | M      |
| X13  | **Locator facts on every action**: alternatives, stability, who else uses the chain, a break the pull request predicts  | M      |
| X14  | **What changed around the run**: deploy markers on the time axis, environment differences from the last green           | S      |
| X15  | **Compare with the last green, without a passing trace**: the failing trace aligned with its last passing execution     | M      |
| X16  | **Every Piwi pointer lands on a moment**: clues, AI citations, the assistant, issues and share links name an action     | M      |
| X17  | **Piwi's own evidence in time**: Web Vitals and the reporter's screenshots stamped when taken; server spans on the axis | M      |

- **X10** reads the joined reporter step (T12) across the test's executions (`test_runs_cases.steps`), as
  `usual-durations.get.ts` already does for one run. A sparkline per action, and a mark on the action where most
  recent failures happened: "failed here in 7 of the last 9 failures". It tells a step that is always slow from one
  that is slow only now.
- **X11** reads `failure_cluster_id`. For the failing action: how many executions of the cluster failed at the same
  call site, and a list of those that kept a trace, each opening the trace view at its failing action. It answers "is
  it the same moment everywhere", the question clustering raises and cannot show today.
- **X12** follows one request across tiers, starting from the action that made it (X6): the captured row's server
  spans and backend logs (G4), the route's handler file from the feature graph (`handled-by` edges, as
  `server/utils/code-reach.ts` reads them) opening in the editor, and the suspect lines (`suspect-lines.get.ts`) that
  fall in that file. No browser-only viewer can go from a click to a server line.
- **X13**: today the locator data serves the failing locator only (`locator-healing.get.ts`, `LocatorHealingPanel.vue`)
  and the execution's list (`ExecutionLocatorsCard.vue`). On any action with a locator, the trace view shows the
  call site's stored alternatives (`locator_snapshots`), how many tests use the chain (`locator_usages`), and, for a
  pull request run, whether its diff is predicted to break the chain (`run_locator_breaks`). With G11, a stored
  alternative can be tried on the snapshot in place.
- **X14** draws the project's markers (`markers`: deploy, config, incident) that fall inside the execution's time
  window on the time axis, and puts the environment differences from the last green (`environment-diff.get.ts`) and
  the reproduction recipe with its bisect (`reproduce.get.ts`) on the Metadata tab. A deploy forty seconds before the
  failing action is a clue on its own: a clue rule cites a deploy marker inside the execution's time window (decided
  2026-12-04).
- **X15** delivers most of X1 without X2's recording cost. The last passing execution of the test has no trace under
  `retain-on-failure`, but it has its reporter steps, its captured requests, its console, often a sampled ARIA
  snapshot of its pages, and its coverage. X15 aligns the failing trace's actions with that execution's steps (T12's
  join) and marks per action: a duration far from the green one, requests made only on one side, console errors
  only on one side, the page-structure diff where a green ARIA sample exists (`PageDiffCard.vue`), and the coverage
  divergence (`coverage-divergence.get.ts`). X1 then adds the page and the call log where a passing trace exists (a
  project that records traces with `trace: 'on'`).
  The Attempts tab compares attempts of one run; X15 compares with another run, at the action level.
- **X16** builds on T6's URL. A clue's citation, an AI diagnosis citation and a cluster's example name an action and
  a snapshot phase, not only an evidence tab. The in-app assistant gains _Ask about this action_, with the action's
  details, call log, ARIA snapshot and requests as its context (shares X7's readers). An issue filed from a failure
  (Jira, GitHub) carries the link and the snapshot of the failing moment. A share link opens the trace view of its
  execution (with T10, since a share link serves the export bundle).
- **X17** puts on the axis what Piwi records with no moment today. The timeline lists the Web Vitals and the capture
  fixtures' screenshots as unplaced: the reporter stamps each with the moment it read it (a field of the wire
  contract, added in `shared/types.ts` and the reporter together), and the axis marks them on the Pages lane. A
  captured request's server spans (`serverTraces`) are drawn as bars under it, once G4 joins the trace's requests to
  the captured ones. The execution's video, the view T4 left, plays on the same clock: the page pane seeks it to the
  selection.

## 9. Retiring the bundled trace viewer

1. **R1, with T3**: **Open trace** opens the trace view. A menu entry **Open in Playwright's trace viewer** stays.
2. **R2, decided 2026-12-04: kept as a fallback.** The `/trace-viewer/` public asset stays, behind **Open in
   Playwright's trace viewer**, for a trace the trace view reads badly or a feature it lacks; nothing is removed, and
   the URL stays. Section 5 measures the trace view page against it; F2 holds the two to the same pixels.
3. **Kept**: **Download**, which serves the full archive (`reconstructTraceZip` stays for it), so Playwright's own
   tools keep working on any trace.
4. **R3, decided 2026-12-04: kept as it is.** The editor service's **Open the trace so far** runs the project's own
   `show-trace` on the developer's machine; the desktop app opens the running test in the trace view (T9).

## 10. Tests and the format watch

- **F1, fixture**: `scripts/record-evidence-trace.mjs` runs one failing test with the workspace's Playwright, tracing
  the DOM, the accessibility tree and a screenshot at each action, and writes
  `tests/fixtures/trace-evidence-<version>.zip` holding every kind of content listed in section 3. It refuses a run that
  failed anywhere but where the test fails on purpose, and replaces each image by a 1-pixel image of the same type. The
  1.60 fixtures stay.
- **F1, format watch**: `tests/unit/trace-format.test.ts` reads that fixture, the other fixtures and the demo's traces,
  and checks every event `type`, every `event` method, every top-level folder of the archive, the keys of each event and
  of a request's parts against `TRACE_FORMAT` (`server/utils/trace-format.ts`), each entry marked _read_ or _ignored,
  with the reason_. It also checks that every stack of a `.stacks` file names an action the parser reads. A Playwright
  upgrade records the fixture again; anything new fails the test by name. B1 and B3 would have failed it.
- **F2, fidelity**: an E2E test opens the same action's snapshot in the bundled trace viewer and in Piwi's DOM view
  and compares the two images within a tolerance, over the fixture's actions. It measures how close the renderer is,
  and guards B2 and G13.
- **Per item**: unit tests for pure functions (model, facts, matching, masking), E2E for each view, the demo's
  runtime check (`app:check:demo:runtime`).

## 11. Obligations of the repository, per item

- **Demo**: seed generator, demo handlers, simulator, `npm run app:seed:demo`; one demo trace recorded with the
  current Playwright.
- **Docs in the same commit**: `features/evidence.md` becomes two pages when T3 ships (evidence, trace view);
  capture fixtures; clues reference; privacy.
- **API reference**: `defineRouteMeta` on each route; the reference is generated.
- **AI context**: a new computed section changes `SectionId`, `DIAGNOSIS_SECTIONS` and `DiagnosisContextCoverage`
  together.
- **Performance**: `npm run app:perf` on every change to what the execution page loads. Budgets for the trace view
  are set after measuring three traces (small, typical, large); an index written at ingestion is added only if the
  measurements ask for it.
- **Licensing**: reporter and `core` changes are MIT; nothing moves from the app into them.
- **Commits**: scopes `app`, `ui`, `reporter`, `demo`, `docs`; a review in fresh subagents before each pull request;
  screenshots in each pull request that changes what people see.

## 12. Order and size

| Phase | Content                                       | Rough size | Result                                                        |
| ----- | --------------------------------------------- | ---------- | ------------------------------------------------------------- |
| 0     | B1, B2, B3, F1                                | 1.5 weeks  | Today's views are right on current Playwright                 |
| 1     | T1, G1, G2, G6, G9, G7, G8, G12               | 3 weeks    | Piwi reads everything a trace holds; clues and AI gain facts  |
| 2     | T11, T12, T2, T3, T4, G3, T5, T6, T7, G5, G10 | 6 weeks    | The trace view exists; **Open trace** opens it                |
| 2b    | G15, G16, G17, T13, T14                       | 1 week     | Every moment the trace records, on one clock in both views    |
| 3     | G4, G14, X6, X8                               | 1.5 weeks  | Network parity                                                |
| 4     | G11, G13, F2                                  | 2.5 weeks  | Locator tools; parity reached                                 |
| 5     | T8, T9, T10                                   | 2 weeks    | Local files, running tests, offline export                    |
| 6     | R1                                            | Built      | **Open trace** opens the trace view; the viewer is a fallback |
| Any   | X1, X3, X4, X5, X7, X9                        | 5 weeks    | What a trace viewer cannot do, inside the trace               |
| Any   | X10 to X17                                    | 6 weeks    | What a trace viewer cannot do, with the rest of Piwi's data   |

Phases 0 and 1 are worth shipping even if the trace view is never built: every item improves the Timeline, the
clues, the AI diagnosis and `explain_failure`. X4, X5, X9, X10, X14 and X15 can ship as soon as Phase 2 is in; X12
needs Phase 3 (G4, X6); X13's in-place trial needs G11. X15 comes before X1 and X2: it gives the comparison with a
green run to every test, with no recording cost. Phase 2b follows Phase 2 directly, since every item after it reads
its clock; X6 reads G15's page of each request, and X17's server spans wait for G4.

Order decided for the items built on Piwi's data: **X15**, then **X10** (both read T12's join, after Phase 2),
**X13** (after Phase 2, its in-place trial after G11), **X12** (after Phase 3). X11, X14 and X16 follow.

## 13. Risks

- **Format drift**: each Playwright release can change the trace. Mitigation: F1, run on every upgrade.
- **Snapshot fidelity**: Playwright's renderer handles many cases (style sheets built by script, `<base>`, blob
  URLs, top-layer elements). Piwi's covers the live state it lists in `server/utils/AGENTS.md`; F2 measures the rest
  before the trace viewer goes.
- **Size of the change**: the Timeline card is already large. Mitigation: T11 first, with no behavior change.
- **Large traces**: loaded traces share a 64 MB budget (`BUNDLE_BUDGET_BYTES`). The model must not hold snapshots.
- **Local files**: a snapshot rendered in the browser has no response header to carry its policy; it uses the inline
  policy the demo uses today.
- **Other languages**: a trace from Playwright for .NET, Java or Python names `sdkLanguage`; locators should be
  written in that language (`proposals/playwright-dotnet.md`). Not planned here.

## 14. Decisions and open questions

Decided on 2026-12-02:

- **A page, not a tab**: the trace view is its own page, `/test-run-cases/:id/trace`; the Timeline tab stays the
  summary of an execution and links into it (section 6.3).
- **The evidence card keeps its tabs**, built from the same pane components, each linking into the trace view at the
  same selection (section 6.3).
- **First of the items built on Piwi's data**: X15, X10, X13 and X12, in that order once their dependencies are in
  (section 12).
- **The three defects are open issues**: [#1727](https://github.com/PiwiTests/piwi/issues/1727) (B1),
  [#1728](https://github.com/PiwiTests/piwi/issues/1728) (B2), [#1729](https://github.com/PiwiTests/piwi/issues/1729)
  (B3).

Decided on 2026-12-04:

- **X2 is dropped**: X15 compares with a green run without a passing trace, so no trace is recorded for it.
- **R2: the bundled trace viewer stays as a fallback**, behind **Open in Playwright's trace viewer** (section 9).
- **R3: the editor service's `show-trace` stays as it is.**
- **G5: attachments per step are read from the trace only**: no migration; a body the trace keeps is served from it.
- **A soft assertion, then a hard failure: the views open on the error that ended the test**, the soft one a step away.
- **X14: a deploy marker inside the execution's time window becomes a clue rule**, besides its mark on the axis.

## 15. Issues

Opened on 2026-12-02 in the fields of the bug report form, after a search of open and closed issues found no
duplicate. Each holds its steps, cause, proposed fix and logs.

| Defect | Issue                                                  | Reproduced                                                                                    |
| ------ | ------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| B1     | [#1727](https://github.com/PiwiTests/piwi/issues/1727) | Function level: a 1.64.1 trace at 0.75.0; `trace-aria-screen-1.63.zip` at 0.79.0 (`cdd7a00c`) |
| B2     | [#1728](https://github.com/PiwiTests/piwi/issues/1728) | Function level: a 1.64.1 trace at 0.75.0; code unchanged at 0.79.0                            |
| B3     | [#1729](https://github.com/PiwiTests/piwi/issues/1729) | Function level: `trace-aria-screen-1.63.zip` at 0.79.0; a 1.64.1 trace at 0.75.0              |

None was checked in a browser against a running server.

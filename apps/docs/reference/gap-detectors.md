---
title: Gap detectors & exposure
description: "Every Test Map detector with the class it reports, what it needs and its evidence, the exposure factors that rank gaps, and what the graph includes."
lang: en-US
---

# Gap detectors & exposure

The [detectors](/guide/concepts#detector) that turn the [Test Map](/features/scenario-gaps) into scenario gaps, the
**exposure** score that ranks them, and the rules that decide what the graph holds. Evidence counts use the last 30
runs of the project's default branch: never a pull-request run, a probe or Flake Lab run, a bisect step or a
reproduction, nor a run flagged as an environment incident. *Changed, unreached* reads the window of
[change coverage](/features/uncovered-changes#one-rule-for-every-changed-file) instead.

## Detectors

The Test Map is recomputed after every run of the default branch, nightly, and on demand (**Recompute** in the Coverage
tab's Gaps view), always for the default branch whatever branch ran last. Every detector reads the runs the
[capture fixtures](/guide/capture-fixtures) record; **Needs** names what else it reads, and a detector stays silent
without it.

| Detector | Class | Finds | Needs | Confidence | Example evidence |
|---|---|---|---|---|---|
| **Success only**<br>`success-only` | blind-spot | a route observed at least five times, always with a 2xx or 3xx status: its error paths never ran | nothing more | observations ÷ 20, plus 0.3 when the route documents an error status; at most 1 | `Observed 412 times over the last 30 runs, always 200` |
| **Declared, never hit**<br>`declared-never-hit` | blind-spot | a route or page the application declares that no test reaches | a [declared surface](/features/scenario-gaps#declared-surface) | 0.7 | `Declared in OpenAPI · 0 tests in 30 runs · documents 200, 404` |
| **Surface drift**<br>`surface-drift` | blind-spot | a route, page, control, link, handler or dependency first seen in the latest run that no test reaches (a handler through the routes it serves, a dependency through the handlers that call it); never a feature, and nothing in the run that built the graph first | nothing more | 0.4 | `Appeared in run #830; no test reaches it yet` |
| **Control nobody exercises**<br>`control-nobody-exercises` | blind-spot | a control on a page that no test's locator targets | the page inventory and the [locator index](/features/locator-usage) | 0.3 plus 0.1 per page, at most 0.8 | `On 12 page(s) · no locator targets it` |
| **Reachable, unvisited**<br>`reachable-unvisited` | blind-spot | a page other pages link to that no test navigates to | the page inventory | 0.4 plus 0.1 per linking page, at most 0.8 | `Linked from 7 page(s) · never navigated to` |
| **Escaped defect**<br>`escaped-defect` | blind-spot | a page with [bug reports](/features/bug-reports) no test names yet, one gap per page | Piwi Picker sending reports | 0.6 plus 0.1 per further report, at most 1 | `Bug report #37: Coupon not applied to the total — no test names it yet` |
| **Fixed without a regression test**<br>`fixed-without-test` | blind-spot | a [bug report](/features/bug-reports) closed in the last 180 days while no test names it | Piwi Picker sending reports | 0.7 | `Bug report #2 was fixed without a regression test: Gift card balance shown twice` |
| **Changed, unreached**<br>`changed-unreached` | blind-spot | an [uncovered change](/features/uncovered-changes#one-rule-for-every-changed-file), at pull-request time: a changed file Piwi can observe that no test reached, in the run or the last 30, and no suite ran a changed line of | the [source control](/guide/source-control) diff: a token for a private repository | 0.9 | `+41 −3 · no test in run #812 or in the last 30 runs` |
| **New error path**<br>`new-error-path` | blind-spot | at pull-request time, an error status (400 to 599) the change makes a route's handler answer with or throw, which no run of the route answered with, this one included | the source control diff (a token for a private repository) and a pull request | 0.55 | `Adds 422 to POST /api/orders · never observed` |
| **New control**<br>`new-control` | blind-spot | at pull-request time, a button, field, select or switch the change adds to a page file, on a page a test reaches, named by its static label, placeholder, name or text | the source control diff (a token for a private repository) and a pull request | 0.5 | `Adds button "Apply promo" on /checkout` |
| **Intent without a test**<br>`intent-without-test` | blind-spot | at pull-request time, a pull request whose title's words (half of them at least) no test's title, describe path, tags or feature holds | the source control diff (a token for a private repository) and a pull request | 0.4 | `feat: apply a promo discount · no test title, tag or feature matches` |
| **Single covering test**<br>`single-covering-test` | fragile | a node exactly one trusted test reaches, or that only untrusted tests reach | nothing more | 0.5; 0.6 when only untrusted tests reach it | `Only checkout › coupon reaches this`; `Only toggles dark mode (flaky) reaches this` |
| **Orphan test**<br>`orphan-test` | fragile | a test whose every reached node went unseen through the default branch's last 30 complete runs | nothing more | 0.4 | `All 3 node(s) it reaches disappeared from recent runs` |
| **Fix did not hold**<br>`fix-did-not-hold` | fragile | a failure cluster that stopped failing, then failed again | nothing more | 0.6 | `Fixed in a1b2c3d · regressed 6 days later` |
| **Incidental catch**<br>`incidental-catch` | fragile | a failure cluster whose recorded fix changed one to three files, no test file among them, that none of the tests it failed is about by name or reaches | [source control](/guide/source-control) | 0.45 | `src/pricing/rounding.ts is caught only incidentally` |
| **Not noticed**<br>`not-noticed` | false-comfort | a route a probe broke while no test noticed (a delay never counts) | [probes](/features/probes) | 0.8 | `A probe (status-500) on POST /api/orders did not make checkout › pay fail` |
| **Passed with errors**<br>`passed-with-errors` | false-comfort | a test whose newest execution in the default branch's last 30 runs passed while the application reported an error: a 5xx from one of its routes, a backend log at error level, or a console error or uncaught page error from its own origin | nothing more; backend logs need the [instrumentation](/guide/backend-logs) | 0.6 | `Passed · run #73 · the backend logged an error on PATCH /api/orgs/current` |
| **Assertion-light**<br>`assertion-light` | false-comfort | a page some test asserts on, every check there only that an element is visible, hidden, attached or in the viewport | the locator index | 0.4 | `2 tests assert on this page, only that elements are present` |
| **Catalog method, no test calls**<br>`catalog-method-no-test-calls` | blind-spot | a page-object method or helper on a reached page that no test runs | the [test functions catalog](/features/test-functions) | 0.5 | `./pages/UsersPage · goToNextPage · page reached by 3, called by 0` |
| **Code nobody executes**<br>`code-not-executed` | blind-spot | the functions of a file no suite ran in the default branch's newest [combined coverage](/features/combined-coverage), or a file recorded by line none of whose lines ran; the 30 files with the most, one gap each | a coverage report or run coverage | 0.4 plus 0.3 times the share of its functions not run; 0.6 for a whole file | `Functions at lines 12–20, 22–30 · no suite ran them at 9a8b7c6` |
| **Single covering function**<br>`single-covering-function` | fragile | the functions of a file exactly one test runs in the tests' latest coverage on the default branch, [quarantined tests](/features/flaky-tests#quarantine-with-a-way-out) left out, or that only quarantined tests run; the 30 files with the most, one gap each | per-test [code reach](/features/code-reach) | 0.5 | `Only checkout pays runs the functions at lines 7–9` |
| **Error path never executed**<br>`error-path-not-executed` | blind-spot | a `catch` block, a `throw`, or a statement answering with an error status (`TypedResults.NotFound()`, `res.status(409)`) that no suite ran, inside a function that ran (inside a file that ran, when the coverage records it by line): the code-level form of *Success only*. The 30 files that ran with the most lines not run, read at the commit's version | a coverage report or run coverage, and the [source control](/guide/source-control) connection to read the files | 0.7 | `Line 59 · return TypedResults.NotFound(); · its function ran, this never did` |
| **Unprobed dependency**<br>`unprobed-dependency` | false-comfort | a dependency a route's handler calls that no probe has decided | server spans | 0.3 plus 0.1 per calling route, at most 0.7 | `Called by 4 route(s) · no probe has checked what happens when it fails` |
| **Not handled**<br>`not-handled` | unhandled, degraded | the application did not cope with a server probe's fault; a finding, not a gap | [server probes](/features/probes#server-probes) | 1 unhandled, 0.5 degraded | `A server probe made POST /api/orders fail; the application did not handle it` |

*Error path never executed* scans brace-syntax source (TypeScript, JavaScript, C#, Java): a comment line is skipped,
and a brace inside a string can end a `catch` block early. It runs on **Recompute** and the nightly sweep, which read
the files through the source control connection; a file the provider cannot serve keeps its gap as it was.

*Passed with errors* leaves out a console line or an uncaught error from another origin's script and the browser's own
*Failed to load resource* line. A response no server sent, such as one the test's route handler fulfilled, is no 5xx of
the application, and a test that fulfills a failing response means to see the page fail, so its page's errors do not
count either.
*Assertion-light* counts any other matcher (a text, a count, a value, an attribute) as a value check, and so is a read
of an element the index cannot name, or a visible element found by a text holding a number
(`getByText('Total: $42.00')`); an `expect` on no locator, such as a downloaded file's name, never reaches the index,
so a page checked only that way reads as light. A test calls a catalog method when one of its default-branch
locator uses does what one of the method's steps does, on the element that step names by test id or name, on a page
its URL pattern matches. A method whose every target comes from a parameter gets no decision.

A trusted test is judged on the default branch's last 30 runs: it did not pass only after a retry in any of them, did
not flip between failing and passing three times across them, did not fail each of its last three, is not quarantined, and was neither skipped nor left unrun in the newest it ran in.
A test with no run among them stays trusted. *Surface drift* raises a node in the run it first appears in; a node
only untrusted tests reach is then a *Single covering test* gap. *Changed, unreached* is covered on
[Uncovered changes in pull requests](/features/uncovered-changes). When each gap closes:
[When a gap closes](#when-a-gap-closes).

Runs record reach to routes and pages: a test reaches every route its page requested, every page it ran a locator
call on, and the page it ended on. Each recompute adds reach to controls and links from the default branch's
[locator index](/features/locator-usage), for uses seen in the last 180 days. A test reaches a control when one of its
locators names it by role and name, when an alternative captured for that locator does, or when the name matches as
Playwright matches it without `exact` (a case-insensitive part of exactly one name of that role). A label,
placeholder or title reaches the one input-like control (textbox, combobox, checkbox, radio, switch, …) carrying that
name. Triage adds reach too (*covered by* or *covered elsewhere*), but *Control nobody exercises* stays silent until a
locator reaches some control on the project. A test that clicks or fills an element no node matches, through a test
id or a CSS selector, might have used any control on that page, so *Control nobody exercises*, *Single covering
test* and *Surface drift* raise none of those controls.

## When a gap closes

Gaps persist across recomputes, so triage survives them. A gap **closes itself** when its detector no longer raises
it, for example once its node gains a trusted test, and a closed gap the detector raises again reopens. Beyond that
rule:

- **Covered by** closes a gap and records the covering test as reaching the node; such a gap stays closed when its
  detector raises it again. A dismissed gap keeps its verdict.
- **Surface drift** stays open until any test reaches the node or the node leaves the graph, unless you dismiss it or
  close it with *Covered by* first.
- **Changed, unreached** closes when a later diff no longer counts its file as uncovered, or when the next recompute
  finds the file reached, out of the coverage scope, deleted or no longer observable. An accepted one closes only once
  a test reaches the file. A file no later diff reads, such as the old path of a rename or a file of an abandoned pull
  request, keeps its gap until a test reaches it or it is triaged.
- **The pull-request detectors** (*New error path*, *New control*, *Intent without a test*) close when a later run of
  the pull request no longer raises them.
- **Not noticed** closes once a probe of its route is noticed.
- **A finding** (*Not handled*) never closes itself: triage it.

A closed gap keeps why it closed: [Close reasons and acted on](#close-reasons-and-acted-on).

## Exposure

A gap's score is its detector's confidence (the table above) times its **exposure**, the geometric mean of four factors. Each factor is
kept between 0.1 and 1, so a missing input lowers the score without zeroing it.

| Factor | From | Reaches 1 at |
|---|---|---|
| **Churn** | commits touching the files: on a pull request, among the base branch's newest twelve in the last 90 days | 12 commits |
| **Age** | on a pull request, the days since the oldest of those commits; older weighs more, since escaped defects concentrate there. The 90-day scan stops it near 0.25 | one year |
| **Escape history** | whether a file was part of a failure cluster's fixing commit, or a bug report from the last 180 days names the gap's page (the page holding its control) | yes, else 0.1 |
| **Priority** | the highest [`piwi:priority`](/reference/test-metadata#ownership-metadata-piwi-annotations) of the tests reaching the node: critical 1, high 0.7, medium 0.4, low 0.2 | critical |

Churn, age and escape history come from the [source control](/guide/source-control) connection and apply to the
files a pull request changed. A gap on a route, a handler or a dependency draws churn and escape history from the
handler files behind it, and a gap on a file's code from that file, read from the diffs default-branch runs recorded over the last 90 days. Each run diffs from
its [last green run](/features/run-changes#the-baseline), so churn counts distinct diffs, and the runs of a red streak count once. Escape history marks the
files in the diff that ended on a fixing commit, which holds every change since the last green run. Age needs each
file's history, so it stays at 0.1 there. The other detectors
rank by priority and confidence. A finding ranks by its severity (1 for unhandled, 0.5 for degraded) times the
route's reach.

## Precision

Each verdict on a gap counts for or against its detector, on that project:

- **For**: accepted at any point, or closed with **Covered by**, even once the gap later closes, unless it was then
  dismissed as *wrong* or *covered elsewhere*.
- **Against**: dismissed as *wrong*, or as *covered elsewhere* (no test was missing). On a finding, *covered
  elsewhere* counts for neither.
- **Neither**: dismissed as *not worth testing*, or with no reason, and never accepted.

A detector's precision is its share of verdicts *for*. Below 60%, on a project with twenty or more verdicts, the
detector [mutes itself](/features/scenario-gaps#triage) there: its rows leave the pull-request comment, the Gaps digest,
the feature map and graph, its gaps sort last in the Gaps view and in the MCP tools, and the Gaps view and
**Settings → About** say so.

### Close reasons and acted on

A closed gap keeps why it closed, shown after its status in the Gaps view:

| Reason | Closed when |
|---|---|
| Acted on in its pull request | A run of the pull request that raised it answered it: reached its changed file, answered with its new status, or a test names its intent |
| A test reached it | A test reached its changed file, outside the pull request that raised it |
| No longer detected | Its detector no longer raises it |
| Covered by a test | Someone closed it with **Covered by** |
| Merged into another gap | Its subject merged into another one's |
| Detector retired | Its detector no longer runs |
| Out of the coverage scope, file deleted, not observable | The [change coverage](/features/uncovered-changes) read of its file |

Beside each detector's precision, Settings › About counts the gaps it raised on a pull request and how many that pull
request acted on. No one triages that number: it says how often a gap led to a test before the change merged.

## Features

A feature groups the routes, pages and controls the tests tagged with it reach. Each recompute also gives it what no
feature reaches, with a confidence below one: the controls on its pages (0.8), the pages they link to under the same
first path segment (0.6) and those pages' controls (0.5), and the declared routes under the same resource path as a
route it reaches, `/api/v1/orders` for `GET /api/v1/orders/:id` (0.6). A gap sits under one feature: the one whose
tests reach its node, else the most confident inference. A gap on a test sits under the test's feature, and one on a
catalog method under the feature owning most of the pages its URL pattern matches. So the map shows what a feature
misses, not only what its tests touch. Dependencies, links, and pages or declared routes under other paths stay
ungrouped.

With three features or more, a node more than half the tests reach, or that more than half the features and three at
least group, is a **hub**, such as the session route nearly every test calls. The feature graph still draws it, but
it adds no member, test, gap or link to a feature; its gaps sit under *Shared by most features*. The groups are rebuilt
on every recompute, so a feature that loses its tag leaves the map.

## What the graph includes

The graph stays proportional to the application's surface, not its data volume:

- **Your own origin only.** Route nodes come from requests to the Playwright `baseURL` of the run's projects (or the
  project's configured route origins); analytics beacons and CDN assets never become nodes.
- **A page load reaches its route.** A page load (`page.goto`, a link followed) reaches the route of its URL, so a
  route a backend serves by navigation is reached. *Success only* counts only the calls a page makes, a form's POST
  included, so a page never reads as a route without its error path.
- **Pages are path patterns.** A page's [page key](/guide/concepts#page-key) is its URL reduced to its path:
  `/orders/123` and `/orders/456` are one node, as is the same path from staging and production. Numbers, UUIDs,
  ULIDs, JWTs and long tokens become `:id`, `:uuid`, `:ulid`, `:jwt` and `:token`, and the host, query and hash are
  dropped; other ids (a Mongo ObjectId, a cuid, a slug) stay in the key, one node per value. A single-page app routed
  by the URL hash (`/#/settings`) is one page, `/`. The page each locator was used on and Piwi Picker's **This page**
  use the same key, where a page of another site keeps its origin in front of the path.
- **Routes drop the query.** `GET /api/orders?page=2` and `GET /api/orders?status=open` are one node, `GET /api/orders`.
- **Controls and links are templated.** Dates, ids and numbers in an accessible name become placeholders, and each
  page keeps at most 200 controls and 200 links. The page inventory reads a page as its URL changes, once per page
  per worker, so a control that renders later, or only in a dialog, is not in it; it records names and links, never
  a field value.
- **Branches stay separate.** A default-branch run writes the canonical graph; any other branch writes rows tagged
  with it, so a route added on a pull request never shows as drift on the default branch. Those rows drop when the
  pull request closes, or after 30 days unseen. Detectors read the canonical graph and the default branch's runs;
  change coverage reads every branch.
- **Old nodes retire.** A node unseen for 30 complete default-branch runs leaves the graph, unless an open, snoozed
  or accepted gap other than *Surface drift* is about it: that node stays until the gap is closed or dismissed, and a
  *Surface drift* gap closes with its node. With a [retention period](/operate/storage#data-retention), a node goes
  with the runs that saw it, whatever gap is about it. Runs count by when they started, so a node seen only in an
  [imported](/guide/importing-runs) past run is old however recently it was imported.

## Related

- [Scenario gaps & the Test Map](/features/scenario-gaps): the Coverage tab and triage
- [Probes](/features/probes): the source of the false-comfort and resilience classes
- [Glossary](/guide/concepts#test-map): the Test Map vocabulary

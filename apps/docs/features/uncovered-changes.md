---
title: Uncovered changes in pull requests
description: "The files a pull request changed that no test observably reaches, and the changed lines no suite ran, posted on the pull request as a comment section and a commit status, with warn-only gate flags."
lang: en-US
---

# Uncovered changes in pull requests

<Needs reporter scm />

A pull request that changes `server/api/orders/[id].patch.ts` while no test ever requests that route passes CI and
proves nothing about the change. When a run finishes, Piwi joins the files its change touched to the tests that
[observably reach](/guide/concepts#reach) them, and names the changed files nothing reaches: the **uncovered
changes**. Each one is a *changed, unreached* [scenario gap](/features/scenario-gaps). Its draft starts from the route or
page the file serves, or the nearest one a test reaches under the same path, with that test named. When the head commit has
[combined coverage](/features/combined-coverage), the same section counts the changed lines too, and names those no
suite ran, in every file.

<figure>
  <img src="/diagrams/uncovered-changes.svg" alt="A pull-request run's changed files are joined to the tests that reach them; each is reached, an uncovered change (a gap), or not counted, with the reason; the result goes to the pull request">
</figure>

## One rule for every changed file

The comment, its commit status, the gate, the MCP tool and the *changed, unreached* detector read one rule. A changed
file is:

| Reach | When | Counted |
|---|---|---|
| **Reached** | a test of this run reached it, or a suite of the head commit's coverage ran one of its changed lines | yes |
| **Reached earlier** | no test of this run did, but a test of the project's last 30 runs did: a run narrowed by a [selection](/features/test-selection), not a missing test | yes |
| **Unreached** | Piwi can observe the file, and nothing above reached it: an **uncovered change**, and a *changed, unreached* gap | yes |
| **Not observable** | nothing maps the file to a test, so nothing can be said either way | no |
| **Out of scope** | the project's [coverage scope](/features/combined-coverage#the-coverage-scope) leaves it out: tests, build output and generated code by default | no |
| **Deleted** | the change removed it | no |

A test reaches a file when it:

- requested a route or visited a page the file serves, matched by the framework's file naming (`server/api/**`,
  `server/routes/**`, Nuxt `pages/**`);
- ran a step whose locator is written in the file (a page object, a helper);
- executed one of the file's functions, with [code reach](/features/code-reach) on.

Piwi can observe a file when one of these could happen to it, or when the head commit's coverage counts its changed
lines. A skipped test reaches nothing. A *changed, unreached* gap closes once its file no longer counts as uncovered
([when a gap closes](/reference/gap-detectors#when-a-gap-closes)).

Before the pull request, the [editor extensions](./editor-coverage#uncovered-changes) mark the lines of an uncovered
change of a page or a server route in the file itself, by a rule of their own: no coverage scope, no window of runs,
and a page counts as reached only when a test's locator acted on it.

The diff comes from the [source control](/guide/source-control) connection. A run of a pull request is compared
with the branch it merges into, so every push reports the whole pull request: the one its CI names, else the one
open on its branch, so a push-triggered workflow reads its pull request too. Any other run is compared with the
commit of the last passing run. A public repository is read without a token, so
its uncovered changes and their gaps appear in Piwi, though nothing is posted; a private one needs a
[SCM credential](/guide/source-control#set-the-credential). With no diff, nothing appears.

## On the pull request

With [pull-request feedback](/features/pr-feedback) turned on, the comment gains an **Uncovered changes** section.
The uncovered changes come first, grouped by ticket (read from the commit messages and the pull request):

```md
#### 🟣 Uncovered changes · 3 of 7 files · 2 tickets
Changed files no test reached, in this run or the last 30 runs. Observed reach, not instrumented coverage.

**PROJ-418**
- `server/api/orders/[id].patch.ts` · changed (+41 −3) · 0 tests in 30 runs
  → [open its gap](https://piwi.example.com/projects/4?tab=coverage&gap=31): **Accept** copies a draft test
```

When the head commit has [combined coverage](/features/combined-coverage), the section also counts the change's lines
that can run (its patch coverage), and names the changed lines no suite ran in the files a test did reach: a test
visiting a file is not a test running the change.

```md
**Patch coverage 82.9%**: 34 of the 41 changed lines ran (unit 28, end to end 19), at `a1b2c3d`.

**Changed lines no suite ran**
- `api/Orders/OrderService.cs` · 7 of 12 ran · not run: 14 to 18, 40
```

The section ends with what it did not count: *Not counted: 2 files Piwi cannot observe, 1 file outside the coverage
scope.*
With **Only comment on failures** on, a run with no failure still gets the comment when its change left a file no
test reached.

Three more detectors read the whole pull request at each run: an error status a route's handler gains that no run
answered with, a control a page gains, and a title no test's words match ([the detectors](/reference/gap-detectors#detectors)).
Their gaps carry the pull request's number, close when a later run no longer raises them
([when a gap closes](/reference/gap-detectors#when-a-gap-closes)), and the section counts them
with a link to the pull request's gaps, where the change-coverage status leads too.

<figure>
  <img src="/screenshots/uncovered-changes.png" alt="The Uncovered changes section of a pull-request comment">
  <figcaption>Patch coverage, the changed files no test reaches, and the changed lines no suite ran.</figcaption>
</figure>

A coverage report uploaded for the commit after the comment, or the run's own coverage arriving after it, posts the
comment again a few seconds later; a later push's comment is never overwritten by an earlier commit's.

When commit statuses are on too, a second status joins the run's own: `piwi/tests/change-coverage` with the default
status context, described as *3 of 7 changed files no test reached*, with the patch coverage when there is one. It is
always **success**, so it informs a reviewer without blocking the merge, and it leads to the pull request's gaps on the
Coverage tab.

The files no test reached are the Test Map's part: they are left out while the *changed, unreached* detector is
[muted](/features/scenario-gaps#triage) on the project, or where the Test Map is declined. The changed lines are
coverage's part and stay either way.

## From an agent

The [`get_change_coverage`](/reference/mcp-tools#get_change_coverage) MCP tool returns the same join for a run or for
an explicit base and head commit, grouped by ticket, without recording anything: each file's `reach`, its `lines`
when the coverage counts them, and the files not counted. The [write-the-missing-test](/features/agent-skills) skill
takes it from there. The REST endpoint is in the [API docs](https://piwitests.dev/demo/settings/api).

## The gate flags

Two warn-only flags of the [CI merge gate](/features/merge-gate#what-only-warns) read the same rule, one per form:
`--max-uncovered-changes` the files, `--min-patch-coverage` the changed lines. They never change the verdict, because
the numbers inform rather than prove, and a stored evaluation keeps their warnings. Run the second after the unit-test
jobs uploaded their reports.

## Limits

- **Observed reach, then lines.** Without coverage, a reached file may still hide an untested branch; with it, the
  changed lines no suite ran name it. An unreached file may be dead code.
- **Naming conventions.** Files map to routes and pages through Nitro and Nuxt file naming; other frameworks rely on
  locators, code reach and coverage, so without those more of their files are *not observable* and not counted.
- **Ten files listed.** The comment names at most ten files per list and counts the rest.
- **A deployed environment.** A run against one reached the [deployed](/features/deployed-environments) application's
  lines: when its deployed commit is not the change's head, or is unknown, the section says so.

## Try it in the demo

<DemoExamples />

## Related

- [Scenario gaps & the Test Map](/features/scenario-gaps): the other gaps, and triage
- [Combined coverage](/features/combined-coverage): the coverage the changed lines are counted on
- [Pull-request feedback](/features/pr-feedback): the comment this section joins
- [Source control](/guide/source-control): the token that provides the diff
- [CI merge gate](/features/merge-gate): the warn-only flags beside the gate's rules

---
title: Test selections
description: "Run only the tests that matter: saved and built-in selections, balanced shards, impact from a diff, and the CI guard that keeps a selection honest."
lang: en-US
---

# Test selections

A **selection** is a named subset of your suite that Piwi resolves from its run history and hands
back as a command to run. Instead of a `@smoke` tag convention and a grep pattern in a CI file that drift apart,
you describe the subset once ("critical tests, under 15 s each, not quarantined") and `piwi run` turns it into the
tests to run. A selection is resolved on demand, never frozen, so a renamed file or a newly flaky test is reflected
at its next resolution.

## Run one

```bash
npx @piwitests/reporter run smoke
```

`piwi run <key>` resolves the selection and runs `playwright test` with exactly those tests. It finds your dashboard
the way the reporter does, through `PIWI_DASHBOARD_URL`, `PIWI_API_KEY` (if auth is on) and `PIWI_PROJECT_NAME`, and
passes anything after `--` straight to Playwright. The run is **stamped** with the selection it came from, so the
[pull-request comment](/features/pr-feedback) names the subset, and the [CI merge gate](/features/merge-gate) can re-resolve the same
definition to check nothing was silently dropped.

If the dashboard is unreachable, `piwi run` [falls back](/reference/cli#select-run) to the last resolution it kept, or to
the full suite: a reporting problem never breaks the test run. Pass `--strict` to stop the pipeline instead. Resolving a
named selection to **zero** tests is always an error.

### Print, shard and reorder

`piwi select <key>` resolves and prints the Playwright arguments instead of running them, for a two-step job. Flags
shape a resolution: `--shard i/n` splits it into shards of even duration, keeping every test that shares a
[lock](/reference/test-metadata#test-locks) in one shard, `--fail-fast` puts the least-reliable tests first without
dropping any, and `--budget 5m` caps its total time. Shard with `piwi run --shard` rather than Playwright's own
`--shard`, which would split a lock: `piwi run --shard` jobs merge into one run that still covers the whole selection.
Every flag and the output formats are in the [CLI reference](/reference/cli#select-run).

### Balanced Playwright shards

A suite sharded with Playwright's `--shard` can be split by duration too: turn on the reporter's
[`balanceShards`](/reference/reporter-options#balanceshards) option. With Playwright 1.62 or later, each shard lists the
suite and asks the dashboard for shards of even recorded duration, keeping in one shard the tests that share a lock, a
serial describe, or a file that is not fully parallel. The option stands aside for `--last-failed`, `--only-changed`,
`--test-list` and `--test-list-invert`, whose selection differs per machine. When the dashboard gives no split covering
the listed tests within 10 seconds, Playwright splits the run. With a timings file named by
[`shardTimings`](/reference/reporter-options#shardtimings), each shard computes the split from it, with no dashboard,
through `@piwitests/shards` (a dev dependency), and records its tests in `piwi-shards/`, which [`piwi shards
merge`](/reference/cli#shards) turns into the next file.

Once the last shard ends, shards that split the run differently, or kept more or fewer tests than they listed, add a run
error. With `balanceShards: 'strict'`, a shard that cannot be balanced fails before any test runs, unless its timings
file is missing.

## Built-in selections

Two selections exist for every project with no setup:

| Key | What it resolves to |
|---|---|
| `failed` | Tests whose most recent execution failed or timed out. |
| `quarantine-free` | The whole suite minus tests under an active [quarantine](/features/flaky-tests). |

## Defining a selection

Save a selection through the dashboard or the [API](https://piwitests.dev/demo/settings/api). The `definition` is declarative
JSON: OR-ed `include` groups, minus OR-ed `exclude` groups, then pins, a budget and a limit — applied in that order.

```jsonc
{
  "include": [
    { "tags": ["smoke"] },
    { "priority": ["critical", "high"], "maxAvgDurationMs": 15000 }
  ],
  "exclude": [{ "quarantined": true }],
  "budget": { "maxTotalDurationMs": 300000, "rankBy": "failureLikelihood" },
  "limit": 200
}
```

Within a group every predicate must hold (AND); a test matches `include` if it matches any group (OR). An empty or
absent `include` starts from the whole suite. The predicates, all optional:

| Predicate | Matches when |
|---|---|
| `ids` | the test-case id is one of these |
| `tags` / `anyTags` | the test carries all / any of these tags |
| `owner`, `priority`, `feature` | the `piwi:` annotation is one of these |
| `files` | the file path matches one of these globs (`**`, `*`, `?`): at most 100, each of up to 500 characters |
| `suitePath`, `text` | the describe chain / title (or file) contains this substring |
| `quarantined`, `flaky`, `neverRun` | the test is (or is not) in that state |
| `minPassRate` / `maxPassRate` | the [pass rate](/guide/concepts#pass-rate) is within bounds (0–1); a test with none matches neither |
| `minAvgDurationMs` / `maxAvgDurationMs` | average duration is within bounds |
| `lastStatus` | the latest execution's status is one of these |
| `failedInLastRuns` | the test failed within its last _N_ [runs](/guide/concepts#test-case) (N ≤ 25); a pass on a retry is no failure |

An unknown predicate is a validation error, so a typo never widens the set.

### Budgets and pins

`budget` turns a selection into a knapsack: tests are ranked (`failureLikelihood`, `recentFailure`, `priority`,
`slowest` or `fastest`) and taken until their summed average duration hits `maxTotalDurationMs`. "The best five minutes
of this suite" is an empty `include` plus a budget. `pins` force individual tests in (`add`) or out (`remove`) by test-
case id, on top of whatever the predicates matched. `limit` caps the count last.

## From a Playwright config

To run `PIWI_SELECTION=smoke playwright test` instead of `piwi run`, resolve the selection in an ESM config (it needs
top-level `await`):

```ts
import { defineConfig } from '@playwright/test';
import { wrapConfig, resolveSelection } from '@piwitests/reporter';

const selection = await resolveSelection(); // reads PIWI_SELECTION; undefined when unset
export default wrapConfig(defineConfig({ grep: selection?.grep ? new RegExp(selection.grep) : undefined }));
```

It stamps the run like `piwi run`, and returns `undefined` (so everything runs) without a named selection or a reachable
dashboard. With `--shard`, that needs Playwright 1.62: below, pass `strict: true`, or a shard may leave tests out.

## Guard it in CI

`piwi gate --require-selection <key>` catches a smoke job that silently shrank: the dashboard re-resolves the
selection's current definition and fails the build if any test it now matches did not run, or ran and failed.

```bash
npx @piwitests/reporter run smoke                 # run the subset, stamping the run
npx @piwitests/reporter gate --require-selection smoke   # then assert it held
```

It composes with the other rules of the [CI merge gate](/features/merge-gate#what-fails-it), which says what it
counts and leaves out.

## In the dashboard, and for agents

The project's **Selections** page lists the built-ins and your saved selections, with a builder that previews what a
definition resolves to (the matching tests, the estimated duration, any warnings and the exact command) before you save
it. Agents use the selection tools of the [MCP server](/reference/mcp-tools#workflow) and the `run-the-right-tests`
skill.

<figure>
  <img src="/screenshots/test-selections.png" alt="The Selections page: built-in and saved selections with their commands, over the suggestions">
  <figcaption>A project's selections.</figcaption>
</figure>

## Health and drift

A selection resolves fresh every time, so the set it runs can change under you: a renamed file drops out of a `files`
glob, a test turns flaky and falls below a `minPassRate`, and the job stays green while covering less. The Selections
tab shows a **drifted** badge when what a selection resolves to now differs from what its last `piwi run` recorded
(the run stamped the hash and count it resolved then), and counts the quarantined tests it carries.

Above the list, a **coverage** line counts the tests that *no* stored selection matches: nothing routine runs them as
a named subset. Built-in selections don't count toward coverage (`quarantine-free` matches almost everything). Agents
get the same data from `analyze_selections`.

## Impact-from-diff

`piwi run impact --base <ref>` runs only the tests your change affects: the tests a changed file defines, the ones
that failed inside it, and the ones that executed it, down to those that ran the changed lines when tests record
coverage. How each file is mapped, and when a change widens the run to the full suite:
[Impact from a diff](/features/change-impact).

## Suggestions

Piwi can _propose_ selections and tags from the history it keeps, with the evidence attached, never applied. The
**Suggestions** panel on the Selections page (and the `suggest_selections` MCP tool) surface three kinds:

- **`@slow` tags**: tests whose average duration is above the suite's 95th percentile.
- **`@feature` tags**: the dominant route family a test hits (say `checkout`) when it carries no `feature` annotation.
- **A mined smoke suite**: a greedy set cover over _observed_ route coverage under a time budget, keeping the test
  that adds the most new routes until the budget is spent. Only stable tests qualify. "Save as selection"
  turns the picks into a selection pinned to exactly those tests.

Coverage here means the routes a test was _seen_ to hit on recent runs, not instrumented code coverage.

## What selections are not

- **Not static analysis.** Predicates read _observed_ history (durations, pass rates, statuses), and impact reads
  what tests were seen to run (frames, code reach, recorded coverage), never a build-time dependency graph.
- **Not a way to hide failures.** [Quarantine](/features/flaky-tests) decides a test's verdict; a selection only decides whether
  it runs. The full suite stays your reference; selections are for the fast loops in between.

## Try it in the demo

<DemoExamples />

## Related

- [Impact from a diff](/features/change-impact): the tests a change affects, down to the changed lines
- [Reuse forecast](/features/reuse-forecast): the test time that ran code identical to an earlier pass
- [Piwi CLI](/reference/cli#select-run): every flag of `select` and `run`
- [CI merge gate](/features/merge-gate): the gate in a CI job
- [Analytics](/features/analytics#test-filter): filter every number by a selection
- [Flaky tests & quarantine](/features/flaky-tests): what decides a test's verdict

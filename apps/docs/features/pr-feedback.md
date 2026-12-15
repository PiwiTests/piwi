---
title: Pull-request feedback
description: "Piwi posts a run's result on the pull request, new failures apart from pre-existing ones, sets a commit status, publishes a check run through a GitHub App, and says when a CI job failed before its tests."
lang: en-US
---

# Pull-request feedback

<Needs reporter scm />

The run URL a CI job prints is a link somebody has to click. Piwi can instead post the result onto the pull request
itself, which is where the person who broke the test already is. To re-run a fixed cluster's tests from the dashboard,
see [Re-run in CI](./ci-rerun).

## What gets posted

A comment, a commit status and, through a [GitHub App](/guide/github-app), a check run get posted when a run finishes,
unless it is one of the runs that [send nothing](/reference/test-metadata#run-origin), such as a run from an editor or
one flagged as an [environment incident](./environment-incidents):

- **A summary comment** on the run's open pull request (the one its CI names when the CI runs in the repository Piwi
  posts to, a pull request from a fork included, else the one open on its branch): one per project and
  [suite](#several-suites-on-one-pull-request), edited on each later run rather than appended. **When to comment**
  decides which runs post it: **on every run** (the default); **when a run fails**, a green run posting only when it
  fixed a failure cluster, left or closed a leak, or left a changed file no test reached; or **when the verdict
  changes** from the last one its project and suite posted, so the first failure and the fix comment, and a first green
  run stays quiet. A comment already posted is updated by any later post of the same run.
- **A commit status**: passed or failed against the pull request's head commit, pull request or not, so a pull request
  shows the result in its checks list. Required for a branch-protection rule. On a GitHub Actions `pull_request` build, or
  a GitLab merged-results pipeline, the status goes to the pull request's head commit, not the merge commit CI built. A run whose only failures are
  [quarantined](./flaky-tests#quarantine-with-a-way-out) tests passes, and the status says how many
  (`118/120 passed, 2 quarantined`); turn on **Quarantined failures fail the commit status** under **Project → Settings
  → Source control** to fail it on any failure. A run that failed with no failed test (a global setup that threw, a
  global timeout, an interrupted run) fails it too (`0/0 passed, run timed out`), and so does a CI job
  [declared](/reference/cli#run-declare) to have failed before its tests. When the run has a diff to read, a
  second status that never fails joins it, `/change-coverage` ([what it counts](./uncovered-changes#on-the-pull-request)),
  and the [CI merge gate](./merge-gate#on-the-pull-request) can post its verdict as `/gate`.
- **A pending status while a CI run runs**, under the same context: `Running`, then how many of its
  tests have a result and how many results failed (`Running: 120 of 400 tests, 2 failed`; a retry counts its failed
  attempt until the run ends), linking the live run, at most once a minute. Bitbucket shows it as in progress. The
  run's final status replaces it; a run cancelled, deleted, interrupted or with no result to report ends it with an
  error status that says so. A pending status an instance posted before it restarted is replaced by the run's final
  status alone.
- **A [check run](#check-runs)**, through a GitHub App only: in progress while the run runs, then its verdict, the
  comment's summary and an annotation on each failing test's line.

What the comment says, in this order:

1. **New failures**: failing now, passing in the last green run. This change caused them.
2. **Pre-existing failures**: already broken before this change. Separated so nobody debugs someone else's bug.
3. **Flaky**: passed on a retry after an earlier attempt failed.
4. **Looks fixed**: `test.fail()` tests that passed, each with "remove `test.fail()`" and its file, since the bug they
   reproduce no longer shows.
5. **New failure clusters**: root causes never seen before in this project.
6. **Fixed by this change**: clusters this pull request closed, with how long they were open. See
   [Did the fix work?](./failure-clusters#did-the-fix-work)
7. **Left open by this change**: [resource leaks](./leak-history) and servers or processes left running that the base
   branch never showed, each with the line that opened it, its last use and where its close goes: its test, an
   `afterAll`, or its fixture's teardown.
8. **Closed by this change**: open leaks, servers and processes of the default branch that the run no longer shows.
   Listed only for a full run of a pull request into the default branch, and only for a leak whose spec file had a
   test that passed in the run and none that failed; a fixture's leak is never listed. The run is read as the change
   merged with its target, as GitHub's `pull_request` checkout is: a branch built on its own head, behind a leak
   added to the default branch since it forked, may list that leak.

Each failure carries its error, its owner and tags when the test declares them (see
[ownership metadata](/reference/test-metadata#ownership-metadata-piwi-annotations)), and, when a locator broke, the
[replacement locator](./locator-healing) captured from the last passing run. The footer reports the CI minutes the run
spent on waits and failed attempts. When there is a diff to work with, the comment adds
[Uncovered changes](./uncovered-changes): the changed files no test reached and, with
[combined coverage](./combined-coverage), the changed lines no suite ran, then **Locators this change breaks**: the locators whose label, test id, placeholder or
translation the diff removes or renames, matched against the base branch's locator index as
[Locator preflight](./preflight) does. It lists only breaks none of whose tests ran in this run (a failing one is
already listed with its failure, a passing one was updated), so it names what the run did not exercise: tests outside
the selection, on another shard set, or in a nightly suite. Each comes with its call site and, for a rename, the
rewritten locator.

<figure>
  <img src="/screenshots/pr-comment.png" alt="The summary comment on a pull request: the run's counts, one new failure with its headline, owner and suggested locator, a pre-existing failure tracked in Jira, a flaky test also flaky on main, a new cluster, a cluster this change fixed, and the CI minutes wasted">
  <figcaption>The summary comment on a pull request.</figcaption>
</figure>

The comment also names the run's suite, commit, CI attempt, environment and tags.

## Several suites on one pull request

Each project gets its own comment, and a run that names its suite with the reporter's `suite` option (or
`PIWI_SUITE`) gets its own status, check run and comment (`piwi/tests / smoke`, `Piwi / smoke`), so a smoke suite and
a full one stop replacing each other's result. A run without a suite keeps the plain names.

```ts
reporters: [['@piwitests/reporter', { suite: 'smoke' }]]
```

## Check runs

With a [GitHub App](/guide/github-app) installed on the repository, a run also gets a check run on the pull request's
**Checks** tab: the comment's summary, and an annotation on each failing test's line of the diff, flaky tests as
warnings. Its conclusion follows the run: `success`, `failure`, `timed_out` for a run its global timeout ended,
`cancelled` for an interrupted one. **Report a failing run as neutral** concludes `neutral` instead, so the check
reports without blocking a merge. A run that ends with no verdict (cancelled, deleted, or interrupted for its silence)
completes its check run `cancelled` or `timed_out`. **Most annotations** (50 by default, 1,000 at most) caps the
annotations, failures first. With both on, the pull request lists the status and the check run: turn **Set a commit
status** off when no branch rule requires the status.

## Turn it on

Turn it on in **Settings → Pull requests** (off by default). It needs:

- **`PIWI_SITE_URL`** set on the dashboard. Every link in the comment is built from it; without it nothing is posted,
  because a comment full of unreachable links is worse than no comment.
- **A [GitHub App](/guide/github-app)** installed on the repository, or **an SCM credential with write
  access** to it, set instance-wide or per project: `repo` on GitHub, `api` on GitLab, `repository` and `pullrequest`
  on Bitbucket. [Source control](/guide/source-control) explains where to set it and what else uses it.
- **Branch and commit metadata on the run**, which the reporter [detects automatically](/guide/ci#what-gets-detected).

## Limits

- Pull-request feedback posts on GitHub, GitLab and Bitbucket Cloud, not on Bitbucket Server or Data Center. On
  Bitbucket the commit status is a build status keyed by the status context, shown on the pull request of the run's
  branch, and the comment's marker is a link reference definition, which Markdown does not render.
- Piwi only ever edits a comment it wrote itself (identified by a hidden marker naming its project and suite), so a
  human comment is never overwritten. On GitHub it looks through the pull request's first 1,000 comments.
- The settings are the instance's: every project posts with the same rules and names.
- Everything here is best-effort: the run is already stored by the time it runs, and a missing token or an unreachable
  host is logged rather than failing your pipeline.
- A comment reports; it does not block. To fail the build on a policy, use the [CI merge gate](./merge-gate).

## Related

- [CI & sharding](/guide/ci): run the reporter in CI
- [CI merge gate](./merge-gate): fail a CI job on the run's analysis
- [Source control](/guide/source-control): the SCM credential and its scopes
- [Auto-heal PRs](./auto-heal): the pull request Piwi opens itself
- [Failure clusters](./failure-clusters): the clusters the comment reports
- [Re-run in CI](./ci-rerun): re-run a cluster's tests from the dashboard

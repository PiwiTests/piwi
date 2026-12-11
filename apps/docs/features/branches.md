---
title: Branches
description: "Branch as a first-class dimension: how Piwi records it, filtering by branch, and baselines computed per branch."
lang: en-US
---

# Branches

<Needs reporter />

Every run Piwi stores is tagged with the git **branch** it came from, and that branch is a real, queryable dimension — not a string buried in metadata. Filter any view to one branch, compare like with like, and let baselines and flakiness scoring stop mixing your feature branches together.

**Needs:** the reporter only — the branch is collected automatically with the rest of the git metadata (`collectScmInfo`, on by default). Nothing to install or switch on.

## How the branch is recorded

On CI, git alone is unreliable: a pull-request checkout is usually a detached `HEAD`, so `git rev-parse` reports the literal string `HEAD` instead of a branch. The reporter resolves the real branch through a fallback chain instead:

1. **`PIWI_BRANCH`** — an explicit operator override, when you want to name the branch yourself.
2. **The CI provider's branch variables** — `GITHUB_HEAD_REF` / `GITHUB_REF_NAME` on GitHub Actions, the merge-request and commit refs on GitLab, and the equivalents for CircleCI, Travis, Azure, Jenkins and Bitbucket. A Jenkins job that is not a multibranch pipeline has no `BRANCH_NAME`: the reporter reads the GitHub Pull Request Builder's `ghprbSourceBranch`, then the Git plugin's `GIT_LOCAL_BRANCH`, then `GIT_BRANCH` without its remote (`origin/develop` records `develop`). Freestyle jobs and declarative pipelines set them, a scripted pipeline does not: set `PIWI_BRANCH` there. On a pull-request build the **source** branch wins over the plain ref, so the run records the branch under test.
3. **`git rev-parse --abbrev-ref HEAD`** — the local answer, used only when it is a real branch. A detached `HEAD` is discarded rather than recorded.

When the provider exposes it, the reporter also captures the **pull-request number**, so [pull-request feedback](/features/pr-feedback) can look the PR up exactly instead of guessing from the branch name, and the pull request's **target branch** (`GITHUB_BASE_REF`, `CI_MERGE_REQUEST_TARGET_BRANCH_NAME`, `SYSTEM_PULLREQUEST_TARGETBRANCH`, `BITBUCKET_PR_DESTINATION_BRANCH`, Jenkins' `CHANGE_TARGET` or `ghprbTargetBranch`, Travis' `TRAVIS_BRANCH` on a PR build), which becomes the run's **base branch** — the branch baselines fall back to. Set `PIWI_BASE_BRANCH` to name it yourself. Branch, PR and base-branch detection happen automatically as part of the reporter's git metadata collection (`collectScmInfo`) — see [CI & sharding → What gets detected](/guide/ci#what-gets-detected).

## The default branch

Each project has a **Default branch** setting in the **Source control** section of its **Settings** tab (placeholder `e.g. main`). Leave it blank and Piwi resolves it from your SCM provider; when the provider cannot tell (no token, or no access to the repository), Piwi asks again ten minutes later, and meanwhile falls back to the branch the reporter names, then the branch most of the project's runs are on, then `main`. The default branch is the reference point for the rest of this page: baselines fall back to it, and "already flaky on the default branch" is measured against it.

## Filtering by branch

On a project page, the **Filters** block carries a **branch** multi-select (the git-branch icon) next to the environment filter. It appears once any of the project's runs carries a branch. With no branch picked, the page reads the project's default branch and the runs that report no branch, like [Analytics](./analytics#branch-policy); **All branches**, at the top of the same list, reads every branch, and the branches you pick read exactly those. The header, the runs list, the test catalog, the failure clusters, the flaky leaderboard, the Flake Lab and the performance trends all follow it; a note under the filters counts the runs on other branches they hide. A project's [default environment](./environments#default-environment) works the same way: with no environment picked the page reads it, **All environments** reads every one, and the note counts the runs in other environments.

The branch is an indexed column, so every project tab (the runs list included), Analytics and the MCP `list_runs` tool filter by it in the database. Runs reported before the column existed carry the branch recorded in their metadata, so old history still filters.

## The project status

The badge beside a project in the sidebar shows the outcome of its latest run, and the **Projects** list and the MCP
`list_projects` tool name that run. By default it is the latest run of any environment and branch, so a run on a
work-in-progress branch or in a scratch environment turns a healthy project red. A **status filter** picks the runs
that set the status instead. A project admin turns on **Only runs in a filter** in the **Status** section of the
project's **Settings** tab, and picks environments, branches and **Full runs only** as in the project page's Filters.
With no branch picked it reads the default branch and the runs that report none; **Copy the project page filters** takes
the filters you picked on the project's pages. The badge's tooltip and accessible name carry the filter, and the
Projects list says when no run matches it yet.

The filter is saved on the project, so every user sees the same status. A project is still listed under **Active** in
the sidebar when any of its runs started in the last ten days. Flake Lab and probe runs never set a status.

## Branch-aware baselines

**Baselines are chosen within an environment and a branch.**

- **The run-level baseline**, what the Changes tab, the stored regression signals, the CI gate, pull-request feedback, the bisect window and the AI diagnosis all compare against, follows the [baseline rule](./run-changes#the-baseline), which prefers the run's own branch, then its base branch ([the figure](./run-changes#the-baseline)). Two feature branches reporting interleaved runs never become each other's baseline. When no earlier full run passed, the Changes tab [falls back to the last failed run](./run-changes#when-no-earlier-run-passed).
- **Choosing the base branch** — the Changes tab lets you take the baseline from any branch with an earlier full run, so a long-lived branch can be compared against `release/2` rather than `main`; the choice is in the URL (`?baseBranch=`) and on the API and MCP tool. See [What changed in a run](./run-changes#the-baseline).
- **The environment, visual and page diffs** of one execution prefer the same environment, then the same branch, then
  the most recent pass (the page diff also prefers the same Playwright release, after the environment): there is no
  base-branch rung ([the rule](./run-changes#one-execution-s-baseline)).
- **Pull-request feedback** builds its "new failures vs. pre-existing" split from the same baseline, so a failure the PR did not introduce is reported as pre-existing, and the `max-new-regressions` rule of the [CI merge gate](/features/merge-gate) counts the same new failures. A failure whose test is already flaky on the default branch, in the project's default environment when it has one, is also marked *Also flaky on `main` … — likely not yours*; the mark does not move it out of the new failures or the gate's count.
- **Performance alerts** — the `perf.regression` [notification](./notifications) measures a run against the previous runs on the same branch **in the same environment**.

## From an agent (MCP)

The MCP `list_runs` tool takes a `branch` argument, so an agent can ask "what is failing on `main`" without pulling every run. `list_flaky_tests` takes no branch; it reads the same default-branch view as the dashboard's flaky leaderboard, in the project's default environment unless its `environment` argument names another or `allEnvironments` asks for every one. See the [MCP server](/features/mcp).

## Notifications

Notification subscriptions can filter by branch and alert only on the default branch, so a noisy work-in-progress branch does not page you. See [Notifications & alerts](./notifications).

## Limits

- **Views read the default branch by default.** Analytics counts each project's default branch (plus runs with no branch) until you pick branches or *All branches* (see [Branch policy](./analytics#branch-policy)). The flaky leaderboard does the same unless you scope it, with the [fallbacks](#the-default-branch) while the default branch is unknown. Both read a project's default environment too, when it has one.
- **Branches are a run dimension, not entities.** There is no per-branch merge-readiness verdict, branch-class gate policy, or retention by branch class.
- **A run needs a resolvable branch.** A purely local run with no CI variables, a detached `HEAD`, and no `PIWI_BRANCH` records no branch at all, so it will not appear under any branch filter. A run the [desktop app](./desktop) starts in a throwaway worktree of a commit (Reproduce here, a bisect step, a Flake Lab run) records the branch of the run it starts from (for Flake Lab, the test's latest failure), or none when git would refuse that name.

## Try it in the demo

<DemoExamples />

## Related

- [CI & sharding](/guide/ci) — how the branch and PR number are detected on each provider
- [Flaky tests](./flaky-tests) — the leaderboard and regression signals the branch filter scopes
- [Analytics](./analytics) — trends you can read one branch at a time
- [Glossary](/guide/concepts) — where branch sits among run, execution and baseline

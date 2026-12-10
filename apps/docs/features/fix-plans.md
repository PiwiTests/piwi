---
title: Fix plans, reproduce & bisect
description: "The next step for a failure, the other ways to fix it, and the recipes to reproduce it locally and bisect to the commit that broke it."
lang: en-US
---

# Fix plans, reproduce & bisect

<Needs reporter />

This page covers what to do about a failure: the **Next** line that picks one action, the **More ways to fix**
toolbox, the fix plan, reproducing and bisecting, and the failures fixed before. A **fix plan** gathers everything
Piwi knows about a failure cluster into one answer to "what do I do about this?": the [AI diagnosis](./ai-diagnosis)
and its validated patch, the ranked [locator replacement](./locator-healing) with the exact file and line to edit,
the failing tests, the owning team, and the command that verifies the work. None of it needs a model: with no AI
provider, a cluster still returns its failing tests, its locator suggestions and its verification command.

## Where to get it

The same plan is reachable three ways:

- **On the cluster and execution pages**: the [**Next**](#the-next-step) line, and the
  [**More ways to fix**](#more-ways-to-fix) toolbox, with a **Copy as Markdown** action for a ticket.
- **As Markdown**: the REST API returns the same rendering as plain text, so a script can drop it into an issue (see the [API docs](https://piwitests.dev/demo/settings/api)).
- **For agents** — the `get_fix_plan` [MCP tool](/reference/mcp-tools#get_fix_plan) returns the structured plan, so an agent gets in one call what a person reads.

The plan also names one Playwright command for the affected tests, by file and title in the projects they failed in, so a moved line still matches; the bisect and every re-run use the same tests, and Piwi records the fix once they pass. A test whose file path or title a command cannot name, when the others need the filter it lacks, is listed under the command as left out: run it yourself.

## The next step

The cluster and the [execution](./evidence#one-execution-diagnosis-first) page lead with a single **Next** line — one action, with a word on why. A policy picks it from what the page knows, first match wins: open a **blocking** failure, **open the run** when the run stopped before the test, **mark resolved** a verified-but-open cluster (unless the diagnosis verified the fix and its patch still applies at the fix's commit: the patch comes first, with _Mark resolved_ in its menu) or one whose ticket is Done and that stopped failing, **open the fix commit** of a resolved cluster whose verified fix put the diagnosed patch in the code (or read the diagnosis when Piwi cannot link the repository's host), **replace the locator** when [healing](./locator-healing) has one, **apply the diagnosed patch** (or follow the diagnosis when its patch is stale, unchecked, missing or already landed), **see what changed** when a fix regressed (ahead of the diagnosis once a verified fix landed the patch), **verify the flake fix** under the condition a
[Flake Lab](./flake-lab) experiment reproduced, **reproduce the flake** under its top untested suspect, **compare
attempts** on a retry pass or a newly flaky test, **re-run in CI** for a crash or failed navigation (with [`run:control`](/operate/project-access#what-each-role-can-do)), **diagnose with AI**, else **reproduce locally**. A step that copies a change says where it comes from: the AI diagnosis with its confidence (and its summary when [**Most likely**](/reference/clues#most-likely) shows another explanation), or locator healing and what it captured the locator from. For a code change the line shows the change itself, up to six lines of the patch or the failing and the recommended locator, with how many lines it leaves out. **Copy apply command** copies `git apply` with the whole patch inline, to run at the repository root (bash, zsh, Git Bash) (**Download .patch** is the portable route), **Copy locator** copies the recommended locator (the primary without a line to rewrite), and **Full patch** opens the whole patch in the Diagnosis section. Where the fix is a code change, the step's **···** menu also holds **Copy retry command**; every other action lives in the toolbox below.

<figure>
  <img src="/screenshots/next-step-change.png" alt="The Next line of a failure cluster: Replace the locator, the edit it copies as a diff under its call site, where the edit comes from, and the Copy apply command button">
  <figcaption>A locator step shows the edit it copies, where the edit goes, and where the replacement comes from.</figcaption>
</figure>

## More ways to fix

Both pages carry one **More ways to fix** toolbox, one line above the evidence: a button each for the diagnosis
and its patch, the locator fix, verify (re-run in CI or locally), reproduce and bisect, fixed before, the tests it
blocked and the fix plan. A button names its section's one-line summary on hover and opens the section in a side panel
beside the page, so no code block opens by default. The panel stays open while you read the evidence, until its close
button or Escape. A next-step action that works in a section (**Full patch**, **Pick from snapshot**) opens it; on a
cluster, the section the next step points at is a card of its own above the line ([the cluster page](./failure-clusters#the-cluster-page)).

## Reproduce and bisect

The fix plan also hands back the two things you do next: a copy-paste recipe that reproduces the failure locally, and a generated `git bisect` that finds the commit that broke it. Both sit in the toolbox's **Reproduce and bisect** section, and travel with the plan through `?format=markdown` and the `get_fix_plan` MCP tool. The exact test command leads; **Show the full recipe ▸** unfolds the checkout and installs, and the bisect follows under **Find the breaking commit**.

The **recipe** is the local reproduction, in order: check out the commit the run failed on (`git switch --detach <sha>`), install dependencies, pin Playwright to the run's version, install the browser it ran on, and run exactly the failing test. Each part degrades on its own (no recorded commit skips the checkout, an unknown version drops the pin), and the run's environment is listed beside it. Every command is `git`, `npm` or `npx`, identical on every system, in **Linux / macOS** and **Windows (PowerShell)** tabs.

```bash
# Check out the failing commit
git switch --detach 9a8b7c6d5e4f30211203f4e5d6c7b8a99a8b7c6d
# Install dependencies
npm ci
# Pin Playwright to the run's version
npm install -D @playwright/test@1.65.1
# Install the browser
npx playwright install chromium
# Run the failing test
npx playwright test "/tests/admin/users.spec.ts:42" --project="Chromium"
```

The **bisect** walks the commits between the last
green run and the failing one, re-running the test at each step — a non-zero exit marks a commit bad — until it names the first commit that broke it, then `git bisect reset` returns you to where you started.

```bash
git bisect start <failing-commit> <last-green-commit>
git bisect run npx playwright test "/tests/admin/users.spec.ts" -g "users\.spec\.ts( @[^ ]+)* Users table paginates 25 rows per page( @[^ ]+)*($)" --project="Chromium"
git bisect reset
```

The bisect needs two commits, the failing run's and the **last green** run's, which the reporter records from git (`collectScmInfo`, on by default): when either is missing, or the two are the same commit, the section says so in one line instead of showing a script. The recipe is always there.

The application under test has to build from the same checkout, started at each commit by a Playwright `webServer`; without one, a reproduction or bisect exercises test changes only.

In the [desktop app](/features/desktop#reproducing-a-failure-and-finding-the-breaking-commit) the same section can do the work for you: **Reproduce here** runs the recipe against the linked folder in a throwaway `git worktree` (your checkout is never touched), and **Find the breaking commit here** drives the whole bisect with live progress, then records the first bad commit on the cluster. For a failure on a team instance, your [editor](/features/editor-failures#ci-failures-in-the-problems-panel) passes the bisect to the desktop app and shares the first bad commit back with its own key; an agent records one with the `set_cluster_bisect` [MCP tool](/reference/mcp-tools).

## Fixed before

An open cluster often isn't new — the same failure, or one close to it, was fixed weeks ago. The fix plan looks back over the project's **resolved** clusters (resolved, or with a verified fix that held) and, when one resembles the open cluster closely enough, shows it in the **Fixed before** section of the toolbox — on both pages, and in the `?format=markdown` export and the `get_fix_plan` MCP tool.

A match is scored deterministically (the same fingerprint family: error kind, masked message, masked locator; the same failing locator; the same spec file or test), and, when an [embedding model](/guide/ai-provider#model-roles) stored vectors for both clusters with the same model, by their similarity too; no model is called. The top three matches are shown, each with **when** it was resolved, the **commit** that fixed it (linked when the repository host is known), **how long** it stayed open, the triage note, the earlier diagnosis and its thumbs feedback (a diagnosis rated unhelpful shows only the thumbs-down, never its text), and one short reason it matched ("same error and locator", "same spec, similar message (0.91)"); the Markdown export and the MCP tool also name its owner. Nothing matches → the section renders nothing, no empty-state noise.

**Apply the same triage** adds the earlier cluster's triage note below the open one's, prefixed `Same as cluster #N:` so the history reads as an intentional reuse; the lines already in the note stay, those Piwi added since the page loaded included. It never changes the open cluster's status — a new cluster is never marked resolved just because an old one was. The same top match is fed to the AI diagnosis as a _Previously fixed similar failure_ clue, so the model can reuse a known fix rather than re-derive it.

## Try it in the demo

<DemoExamples />

## Related

- [AI diagnosis](./ai-diagnosis): the diagnosis and validated patch a fix plan wraps
- [Failure clusters](./failure-clusters) — the clusters a fix plan is attached to
- [Auto-heal PRs](./auto-heal) — when Piwi opens the locator fix as a pull request itself
- [MCP server](/features/mcp) — the `get_fix_plan` tool
- [Desktop app](/features/desktop#reproducing-a-failure-and-finding-the-breaking-commit) — run the recipe and drive the bisect locally

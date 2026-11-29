---
# https://vitepress.dev/reference/default-theme-home-page
layout: home
title: "Piwi: free, self-hosted Playwright dashboard"
titleTemplate: false

hero:
  name: "Piwi"
  text: "Your Playwright results, kept and explained"
  tagline: "Free, self-hosted, zero telemetry. CI throws away every report it makes. Piwi keeps them, then groups the failures by root cause, scores the flaky tests, and finds the locator you should have used."

  actions:
    - theme: brand
      text: Getting started
      link: /guide/getting-started
    - theme: alt
      text: Live demo
      link: https://piwitests.dev/demo/
    - theme: alt
      text: GitHub
      link: https://github.com/PiwiTests/piwi

# The product shot under the hero is theme/components/HomeShot.vue. The
# catalog's cards, one per catalog group, are placed by <HomeCatalog /> below,
# filled in by transformPageData in .vitepress/config.mts. A section's small
# label above its heading is its data-eyebrow (theme/custom.css, Home page).
---

<div class="home-section" data-eyebrow="In five minutes">

## One CI failure, followed to its fix

<p class="home-lead">A red run on the dashboard, the failing line in VS Code, the right locator picked on the live page, the fix watched as CI runs it, then a week of kept runs and a coding agent finishing a test. The tools on screen are the real ones, played and checked by a script every night. The agent at the end is not a model: its moves are scripted, and the tools it calls are real.</p>

<figure class="home-shot home-video home-showcase">
  <video src="/videos/showcase-full.mp4" controls preload="none" playsinline poster="/screenshots/showcase-poster.jpg" aria-label="Piwi's five-minute showcase, subtitled: a red CI run on the dashboard, debugged in VS Code, fixed with Piwi Picker, watched as CI runs the fix, then a week of runs, analytics and a coding agent finishing a test"></video>
</figure>
<p class="home-shot-caption">Subtitled, over Debussy's <em>Clair de lune</em> played by Laurens Goedhart (<a href="https://creativecommons.org/licenses/by/3.0/">CC BY 3.0</a>). <a href="/blog/the-demo-video-is-a-test">How the video is made</a> · <a href="https://youtu.be/ugsqKraU1KY">on YouTube</a>.</p>

</div>

<div class="home-section" data-eyebrow="Kept">

## Every run stays, with its evidence

<p class="home-lead">CI deletes the report when the job ends. Piwi keeps every run of every project, with its trace, screenshots, video and network log, so "has this always been flaky?" and "did my fix hold?" have an answer.</p>

<div class="home-row">
<div class="home-text">

### Watch the run while it executes

The reporter streams each test as it finishes, and prints a `View run:` link at the end. Every test keeps its
history across runs: the commit it started failing at, the shard and browser, how long it takes.

[Your first failure, explained →](/guide/first-failure)

</div>
<figure class="home-shot home-video">
  <video src="/demo-live-run.mp4" autoplay loop muted playsinline controls poster="/screenshots/demo-live-run-poster.png" aria-label="A run streaming into the dashboard, each test landing as it finishes"></video>
</figure>
</div>

</div>

<div class="home-section" data-eyebrow="Explained">

## Forty red tests, three causes

<p class="home-lead">Piwi reads what a run left behind and says what broke. A run that failed because staging was down is flagged as an environment incident and kept out of every verdict that compares runs.</p>

<div class="home-row home-row-flip">
<div class="home-text">

### Failures grouped by root cause

Failures that share an error fingerprint join one cluster, with what varies masked: ids, URLs, timestamps. A cluster
is triaged once, gets an owner and a known issue, and Piwi says whether its fix worked.

[Failure clusters →](/features/failure-clusters)

</div>
<figure class="home-shot home-crop" style="--zoom: 1.234; --x: -22%; --y: -6.6%; --ratio: 1037 / 632">
  <img src="/screenshots/tour-run-clusters.png" alt="A run's failures grouped into two clusters, each with its tests and its error">
</figure>
</div>

<div class="home-cards">
<div class="home-card">

### Flaky, scored

Each intermittent test gets a score from 1 to 100, a root-cause class and the CI minutes it wastes, the expensive ones
first, and quarantine with a way out. [Flaky tests →](/features/flaky-tests)

<figure class="home-shot home-crop" style="--zoom: 1.27; --x: -25.4%; --y: -7.4%; --ratio: 8 / 5">
  <img src="/screenshots/flaky-tests.png" alt="A project's flaky tests, each with its root-cause class, its retry passes and its quarantine">
</figure>
</div>
<div class="home-card">

### The likely cause, first

A failing test opens on its headline: what most likely broke, the clues behind it and what to do next. An LLM you
configure can add a diagnosis against your git diff; it is off by default. [AI diagnosis →](/features/ai-diagnosis)

<figure class="home-shot home-crop" style="--ratio: 8 / 5">
  <img src="/screenshots/failure-headline.png" alt="A failing test's headline: the most likely cause, the next step and the cluster it belongs to">
</figure>
</div>
</div>

</div>

<div class="home-section" data-eyebrow="Fixed">

## The locator you should have used

<p class="home-lead">A button is renamed and every test that clicks it goes red. The fix is usually one line, and Piwi saw the page the last time those tests passed.</p>

<div class="home-row">
<div class="home-text">

### Ranked replacements from the last passing run

While tests run, the capture fixtures record each locator's element. When one stops matching, Piwi ranks the
replacements and recommends the one in your locator's own style. Healing never rewrites your test.

[Locator healing →](/features/locator-healing)

</div>
<figure class="home-shot">
  <img src="/screenshots/locator-healing.png" alt="A broken locator, the recommended fix in its own style, and the ranked alternatives">
</figure>
</div>

<div class="home-cards">
<div class="home-card">

### The fix as a pull request

Opt in, and Piwi opens the one-line locator edits as a pull request with the score and the command that verifies
them. You review and merge it, Piwi never does. [Auto-heal PRs →](/features/auto-heal)

<figure class="home-shot home-crop" style="--ratio: 784 / 470">
  <img src="/screenshots/heal-pr.png" alt="A pull request opened by Piwi: two broken locators replaced, with their scores and the command that verifies them">
</figure>
</div>
<div class="home-card">

### On every pull request

The run's result, new failures apart from those already failing on the base branch, and a commit status from the
[merge gate](/features/merge-gate)'s verdict. [Pull request feedback →](/features/pr-feedback)

<figure class="home-shot home-crop" style="--ratio: 784 / 470">
  <img src="/screenshots/pr-comment.png" alt="Piwi's comment on a pull request: new failures, pre-existing failures and flaky tests">
</figure>
</div>
</div>

</div>

<div class="home-section" data-eyebrow="Where you work">

## The same results, outside the dashboard

<div class="home-tiles">
<div class="home-tile">

### Your editor

The latest CI failures at their lines in VS Code and the JetBrains IDEs, the heal as a quick fix.
[Editor extensions →](/features/editors)

<figure class="home-shot">
  <img src="/screenshots/vscode-heal.png" alt="VS Code with a CI failure at its line and the heal offered as a quick fix">
</figure>
</div>
<div class="home-tile">

### Your browser

Piwi Picker ranks stable locators on the live page and records a flow into a spec. It works standalone.
[Piwi Picker →](/features/extension)

<figure class="home-shot">
  <img src="/screenshots/picker-pick.png" alt="Piwi Picker ranking the locators of a button on a live shop page">
</figure>
</div>
<div class="home-tile">

### Your machine

The whole dashboard as a desktop app, with no Docker or Node, and local runs from its window.
[Desktop app →](/features/desktop)

<figure class="home-shot">
  <img src="/screenshots/desktop-run-live.png" alt="The desktop app following a local run live, its page beside the test code">
</figure>
</div>
<div class="home-tile">

### Your coding agent

An MCP server in the dashboard's own process: Claude Code, Cursor or Copilot read your failures and triage them.
[MCP server →](/features/mcp)

<figure class="home-shot">
  <img src="/screenshots/mcp-tool-details.png" alt="The details of the MCP tool that gives an agent everything needed to fix one failure cluster">
</figure>
</div>
</div>

</div>

<div class="home-section home-start">

## Start in three steps

### 1. Run the dashboard

With Docker:

::: code-group

<<< @/snippets/docker-run.sh [Linux / macOS]

<<< @/snippets/docker-run.ps1 [Windows (PowerShell)]

:::

The same dashboard also runs as the [desktop app](/features/desktop), with no Docker and no Node, or with
`npx @piwitests/server` on Node 22 or later. It answers at `http://localhost:3000`.

### 2. Connect your suite

From your Playwright project:

```bash
npx @piwitests/reporter init --server-url http://localhost:3000 --project my-project
```

`init` installs the reporter, wraps your `playwright.config`, adds the capture fixtures and records the
connection in `.env.example`; every step is safe to re-run. [Getting started](/guide/getting-started) covers
the other ways to run the dashboard, and [Reporter](/guide/reporter) the manual setup.

### 3. Run your tests

```bash
npx playwright test
```

The run streams into the dashboard while it executes, and the reporter prints a `View run:` link at the end.

</div>

<div class="home-section">

## What it costs, and what it is not

<div class="home-cards">
<div class="home-card">

### Free, on your server

No account, no seats, nothing counted. The dashboard is fair source under FSL-1.1-MIT; the reporter and the
integrations are MIT. Your results stay where you run it, and Piwi never phones home.

</div>
<div class="home-card">

### Playwright-only, pre-1.0

Being Playwright-only is what makes traces, step timing and locator healing first-class. A minor release can carry
breaking changes. For JUnit, pytest and Cypress results in one place, [Why Piwi?](/guide/comparison) says which tool
fits better.

</div>
</div>

</div>

<div class="home-section home-faq">

## Questions

<div class="home-faq-grid">
<div>

### How is it different from Playwright's HTML report?

The HTML report shows one run, and CI deletes it with the job. Piwi keeps every run, so it can say whether a test is
flaky, when it started failing and whether the fix held.

</div>
<div>

### Where are my results stored?

On the server you run: a SQLite file and a folder by default, or PostgreSQL and an S3-compatible bucket. There is no
telemetry; [Privacy & data flow](/guide/privacy) lists every outbound call the server makes.

</div>
<div>

### Do I need an AI key?

No. Clusters, flaky scores, locator healing and environment incidents are computed without a model. An LLM you
configure adds diagnoses.

</div>
<div>

### Does it work with my CI?

Any CI that runs `npx playwright test`, with two environment variables set. On the CI systems the reporter recognizes,
GitHub Actions and GitLab among them, it reads the branch, commit and build, and a run's shards merge into one.
[CI & sharding](/guide/ci)

</div>
</div>

</div>

<div class="home-section home-catalog-section" data-eyebrow="Everything Piwi does">

<HomeCatalog />

</div>

<div class="home-section next-steps">

## Where to go next

<div class="next-steps-grid">
<div>

### I write Playwright tests

- [Your first failure, explained](/guide/first-failure): one failing test, from its headline to its evidence
- [Core concepts](/guide/core-concepts): run, test case, execution, failure cluster, baseline
- [Capture fixtures](/guide/capture-fixtures): the one file behind locator healing, network timing and console capture
- [CI & sharding](/guide/ci): two environment variables, and every shard merged into one run
- [Browser extension](/features/extension) and [Editor extensions](/features/editors): Piwi where you write the tests
- [Write, run and fix a test](/features/write-run-fix): a test from an empty spec to a passing run, with the tool for each step

### Something is red right now

- [Is this test failing because of my change, or is it flaky?](/recipes/regression-or-flaky)
- [Why does my Playwright test fail on CI but pass on my machine?](/recipes/fails-on-ci)
- [Forty tests are red: where do I start?](/recipes/mass-failure)
- [A locator broke after a UI change: what should I use instead?](/recipes/broken-locator)
- [Our suite is unreliable and I have one afternoon](/recipes/flaky-cleanup)
- [Our suite takes too long: where is the time actually going?](/recipes/faster-suite)

</div>
<div>

### I run Piwi for a team

- [Deployment](/operate/deployment): Docker, Compose, Kubernetes and one-click hosts
- [Production checklist](/operate/production-checklist): what to set before anyone else can reach it
- [Authentication](/operate/authentication): sign-in and OAuth, with [access, roles and groups](/operate/project-access) and [API keys](/operate/api-keys)
- [Upgrading](/operate/upgrading): what a version bump does, and why there is no downgrade

### I report to people who don't open Piwi

- [Quality reports](/features/quality-reports): the Analytics page as a document, sent on a schedule
- [Dashboards](/features/dashboards): saved analytics dashboards, shared with a team or shown on a wall screen
- [Notifications & alerts](/features/notifications): email, Slack, Microsoft Teams and webhooks
- [Share links](/features/share-links): a read-only link for someone without an account

### I connect an agent or automate

- [MCP server](/features/mcp): your test history as tools a coding agent can call
- [Agent skills](/features/agent-skills): the failure-fixing workflow, installed into your project
- [Piwi CLI](/reference/cli): `init`, `gate`, `select`, `probe` and `report`
- [API docs](https://piwitests.dev/demo/settings/api): every endpoint, rendered from the dashboard's own OpenAPI spec

</div>
</div>

Everything Piwi does, with what each feature needs, is on [All features](/reference/features).

</div>

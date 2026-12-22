---
title: Piwi CLI
description: "Every command and flag of the piwi CLI that ships with @piwitests/reporter: init, skills, gate, report, coverage, select, run, run declare, plan, rerun, shards, probe, flake, ai, codegen, preflight, bug, mcp and runs."
lang: en-US
---

# Piwi CLI

The `@piwitests/reporter` package ships a command-line tool, `piwi`, for the things that happen *around* a test run: wiring a project up, gating a CI job on the dashboard's analysis, running a saved test selection, turning a recording into a spec, and managing AI-step artifacts and agent skills. This page is the reference for every command and flag; each command's own `--help` prints the same list.

## Invoking it

Run it through the package name so `npx` resolves this package:

```bash
npx @piwitests/reporter <command> [options]
```

> The package is `@piwitests/reporter`; its command is `piwi`. A plain `npx piwi …` would fetch an unrelated `piwi` from npm — invoke it through the package name. Once the reporter is a project dependency, `npx piwi <command>` resolves the local binary and works too. `npx @piwitests/reporter --version` prints the version it runs.

| Command | What it does |
|---|---|
| [`init`](#init) | Wire a Playwright project up to a Piwi server |
| [`skills`](#skills) | Install the Piwi agent skills into this project |
| [`gate`](#gate) | Fail a CI job on the dashboard's analysis of a run |
| [`report`](#report) | Print a [quality report](/features/quality-reports) as Markdown, PDF, HTML, XLSX or JSON |
| [`coverage`](#coverage) | Upload another tool's coverage report of a commit, for [combined coverage](/features/combined-coverage) |
| [`select`](#select-run) | Print the Playwright args for a saved test selection |
| [`run`](#select-run) | Run a saved test selection with `playwright test` |
| [`run declare`](#run-declare) | Record a CI job that failed before its tests reported, so its pull request says so |
| [`plan`](#plan) | Plan a run that reuses the passes whose code has not changed (experimental) |
| [`rerun`](#rerun) | Run the tests a [CI re-run](/features/ci-rerun) from the dashboard asked for |
| [`shards`](#shards) | Build the next timings file of balanced shards from their records |
| [`probe`](#probe) | Run the dashboard's probe plan and record what the suite noticed |
| [`flake`](#flake) | Make a flaky test fail on demand under its suspects' conditions, then verify the fix |
| [`ai`](#ai) | Manage committed natural-language AI-step artifacts |
| [`codegen`](#codegen) | Turn a steps file (a Piwi Picker recording) into a Playwright spec |
| [`preflight`](#preflight) | List the test locators your change breaks, and fix them |
| [`bug`](#bug) | Write a bug report's failing test into the project and run it once |
| [`mcp`](#mcp) | Serve the run tools of this machine's editors and desktop app to a coding agent, over stdio |
| [`runs`](#runs) | Run the suite once in the [Runs window](/features/desktop-runs-window), every worker live, with nothing else installed |

The commands that talk to a dashboard, all but `ai resolve`, find it in their flags first, then in the environment: `PIWI_DASHBOARD_URL` (dashboard URL), `PIWI_API_KEY` (API key) and `PIWI_PROJECT_NAME` (project), then in the project's `.env` (the one `init` writes), then in the running [desktop app](/features/desktop). `bug`, `codegen` and `preflight` read the `.env` of the Playwright config's folder (the nearest one within the repository), the working directory and the repository root, in that order: the URL comes from the first of them that names one, with that file's API key or none, and the project from the first that sets one. A key in a `.env` that names no URL is never sent to another file's URL. The other commands read the working directory's `.env`. An empty variable counts as unset. `PIWI_DESKTOP_APP` places the desktop app with the reporter's three modes: `off` never uses it, `prefer` uses it before the environment and the `.env` outside CI (a `--server-url` flag still wins), and `fallback`, the default, uses it only when no flag, variable or `.env` names a URL or an API key. The command line reads the mode from `PIWI_DESKTOP_APP` only, not from the `desktopApp` option of the Playwright config that `init --desktop-app` writes: set `PIWI_DESKTOP_APP=prefer` in the environment to get the same behavior from the commands. `ai resolve` reads `PIWI_DASHBOARD_URL` and `PIWI_API_KEY` from the environment only.

The desktop app's token is held to a proof: the first request that carries it waits for the server at the address to prove it holds the token, and a command whose server does not stops with one line instead of sending it. A command the app starts marks the key it exports with `PIWI_DESKTOP_KEY=1`; a key you set yourself is sent as before.

Text from the dashboard or from a test suite is printed without the control characters a terminal acts on, and on GitHub Actions, Azure Pipelines and TeamCity in a form the CI does not read as a command. `--json` output holds the same data everywhere. The code or the report `bug`, `codegen` and `report` print reaches a file as it is.

A key given as `--api-key` shows in the shell history and in the machine's process list: prefer `PIWI_API_KEY`, or the `.env`, on a machine others use.

Every command refuses an option it does not know, one given twice, one missing its value and an argument too many, and exits `2` before it does anything. A value that starts with `--` is written `--option=value`. `-h` or `--help` anywhere among a command's own arguments prints its help and does nothing else; what follows `--` goes to `playwright test` (`rerun` and `runs` pass on every argument they do not list).

A request that gets no answer, a proxy's `502`, `503` or `504` or a rate limit is tried again twice, after 1 and 3 seconds or the wait the answer asks for (`Retry-After`, 30 seconds at most), with a line on stderr each time; one that takes longer than its limit, a minute for most, is not. Node goes through the proxy of `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` only with `NODE_USE_ENV_PROXY=1`, from Node.js 22.21 and 24.5: set it on a machine that reaches the dashboard through one, for the commands and the reporter alike.

A command that starts Playwright (`run`, `bug`, `flake`, `probe`, `preflight --run`) gives the run the dashboard, the key and the project name its own `--server-url`, `--api-key` and `--project` name, over the options of the Playwright config, so its results go where the command reads from. `flake --no-upload` does not. A `--server-url` the command has no key for is given to the run with none: a key the config or a `.env` holds is never sent to it.

An API key goes only to the URL it came with: a key exported in the environment is never sent to a URL the `.env` names, and an `--api-key` flag is never sent to a URL that comes from a `.env` or the desktop app. The command then says so in one line on stderr; pass `--server-url` with the key to name the instance it is for. Nor does a key follow a redirect to another origin (only to the same one, or from `http://` to `https://` on the same host): the request goes on without it, and one line on stderr names the origin to point the dashboard URL at. A key sent in plain `http://` to another machine is told on stderr too, once per dashboard.

## `init`

Wire a Playwright project up to a dashboard. It installs the reporter as a dev dependency, wraps `export default defineConfig(...)` with [`wrapConfig(...)`](/guide/reporter#installing-via-wrapconfig), creates the [capture-fixtures](/guide/capture-fixtures) file, records `PIWI_*` connection settings in `.env` / `.env.example` (and `.gitignore`), and installs the [agent skills](/features/agent-skills). **Every step is idempotent** — safe to re-run — and a config shape it will not rewrite is reported as `manual` with the exact change to make. See the [one-command setup](/guide/getting-started#fast-path-one-command) in Getting started.

The `.env` it writes sits next to the Playwright config, where `npx playwright test` reads it: the reporter takes `PIWI_DASHBOARD_URL`, `PIWI_API_KEY` and `PIWI_PROJECT_NAME` from it for whatever the config and the environment leave unset, so the config needs no dotenv loading ([Values from `.env`](/reference/reporter-options#values-from-env)). `init` creates it readable by you alone. The file stays out of git; in CI, set the same variables as secrets.

When git already tracks that `.env`, adding it to `.gitignore` would not untrack it, so `init` writes no API key into it: the `env` step is reported as `manual`, and the rest of the setup goes on. Set `PIWI_API_KEY` in the environment (in CI, as a secret), or untrack the file with `git rm --cached .env` and run `init` again. The same goes for a `.env` in a repository git gives no answer about (git missing, or refusing a repository another user owns): make `git ls-files .env` work there, or set the key in the environment. Nor does `init` write the key through a `.env` that is a link (symbolic or hard) to another file: put a file of its own in its place. With `PIWI_API_KEY` set in the environment and no `--api-key`, such a `.env` needs no key, and `init` reports the step as done.

In a monorepo, run `init` in the package that holds the Playwright config, or point `--cwd` at it: every step then applies to that package, with the package manager its workspace's root names (the `packageManager` field or the lockfile). Run at the root of a workspace (`workspaces` in `package.json`, as npm, Yarn and Bun declare one, or a `pnpm-workspace.yaml`) that holds no Playwright config of its own, `init` looks for the workspace packages that hold one:

- **One**: it wires that package, and says which.
- **Several**: in a terminal, it lists them and asks which one to wire. In CI, without a terminal or with `--json`, it wires none, names them, and asks you to run it again with `--cwd <package>`; the JSON plan lists them under `workspace.packages`.
- **None**: it reports the missing config, as in any other folder.

```bash
npx @piwitests/reporter init --server-url http://localhost:3000 --project my-project
```

| Flag | Description |
|---|---|
| `--server-url <url>` | Dashboard URL to write into the config (env `PIWI_DASHBOARD_URL`, else the URL the project's `.env` names, default `http://localhost:3000`). A URL holding a user or a password is refused, since the config is committed |
| `--no-server-url` | Write no URL into the config: the reporter finds the [desktop app](/features/desktop) running on the machine, or reads `PIWI_DASHBOARD_URL` |
| `--project <name>` | Project name to report under (default: your package/folder name) |
| `--desktop-app <mode>` | Write [`desktopApp`](/guide/reporter#local-runs-to-the-desktop-app-ci-to-a-team-server) into the config: `prefer` sends local runs to the desktop app while it runs, and CI runs to `--server-url`; `fallback` or `off` |
| `--api-key <key>` | API key to write into `.env` (env `PIWI_API_KEY`), where the reporter reads it. Given as this flag, it replaces the key the file holds, and the URL with it; from the environment, it only fills in a missing one. It never goes into a `.env` git tracks or cannot say it does not, nor through a link. Omit to leave a `.env.example` placeholder you fill in yourself |
| `--cwd <path>` | Project root to operate on (default: current directory) |
| `--skills <list>` | Comma-separated skills to install, or `all` / `none` (default: the six workflow skills) |
| `--skills-dir <path>` | Directory to install skills into (default: `.claude/skills`) |
| `--skills-only` | Only install skills; do not touch the config or env |
| `--no-skills` | Configure the project but install no skills |
| `--no-install` | Do not run the package manager; record the dependency only |
| `--force` | Overwrite skill files that already exist |
| `--dry-run` | Report every change without writing anything |
| `--json` | Print the plan/result as JSON (for agents) |
| `-h`, `--help` | Show help |

**Exit codes:** `0` done, steps left to finish by hand included · `1` a step failed, such as the package manager's install · `2` bad arguments, a `--cwd` that is no folder or a URL it refuses.

## `skills`

Install the Piwi [agent skills](/features/agent-skills) into a project — agent-agnostic Markdown that lets a coding agent investigate failures, heal locators, and stabilize flaky tests. `init` installs these for you; use `skills` to add them to a project that already has the reporter, or to a different skills directory.

```bash
npx @piwitests/reporter skills list
npx @piwitests/reporter skills add [names...] [options]
```

The seven skills are `setup-piwi`, `investigate-failure`, `apply-locator-healing`, `stabilize-flaky-tests`, `run-the-right-tests`, `write-the-missing-test` and `fix-a-reported-bug`. `add` with no names installs all of them. Each installed file is stamped with the reporter's version (`piwi-version`) and a hash (`piwi-hash`); `add` reports a skill as `outdated` when an older release installed it and it was never edited, and replaces it, and as `edited` when it changed since it was installed, and keeps it.

| Flag (for `add`) | Description |
|---|---|
| `--dir <path>` | Directory to install into (default: `.claude/skills`) |
| `--cwd <path>` | Project root to operate on (default: current directory) |
| `--force` | Replace a skill that was edited since it was installed (an untouched skill from an older release is always updated) |
| `--dry-run` | Report what would be written without writing |
| `--json` | Print the results as JSON |

## `gate`

Fail a CI job on the dashboard's analysis of a run: the [CI merge gate](/features/merge-gate), which says what each rule counts, what it leaves out and how its verdict reaches the pull request. Point it at a run, give it at least one policy rule, and it exits non-zero when the rule is violated. The run defaults to `./piwi-run.json` (the reporter's [output file](/guide/ci#getting-the-run-url-back-out-of-ci)) when present.

```bash
npx @piwitests/reporter gate --max-new-regressions 0 --fail-on-flaky
```

**Exit codes:** `0` satisfied · `1` violated · `2` could not evaluate: bad arguments (an unknown option, an option without its value or given twice, a count that is not a whole number, a `--run-id` that is not a run id), an unreachable dashboard, a run that has not ended (still so once `--wait` is over), or one the key cannot see · `3` inconclusive: the run is an [environment incident](/features/environment-incidents), so it cannot say whether the change is good.

| Flag | Description |
|---|---|
| `--run-id <id>` | Run id to evaluate |
| `--from-file <path>` | Read `runId` from the reporter's output JSON |
| `--wait <duration>` | Wait this long at most (`10m`, `90s`) for a run that has not ended, asking every 5 seconds: a [sharded run](/features/merge-gate#after-a-sharded-run) ends with its last shard |
| `--server-url <url>` | Dashboard URL (env `PIWI_DASHBOARD_URL`, `.env`, the desktop app) |
| `--api-key <key>` | API key (env `PIWI_API_KEY`, `.env`) |
| `--require-tag <tags>` | Comma-separated; every test carrying the tag must pass |
| `--max-failed <n>` | Fail when more than *n* tests failed |
| `--max-new-regressions <n>` | Fail when more than *n* tests newly started failing |
| `--max-new-flaky <n>` | Fail when more than *n* tests newly became flaky |
| `--max-quarantined <n>` | Fail when more than *n* tests are quarantined |
| `--fail-on-new-cluster` | Fail when this run introduced a new failure cluster |
| `--fail-on-flaky` | Fail when this run contains any flaky test |
| `--require-selection <key>` | Fail when a test the named selection matches did not run or failed |
| `--max-leaks <n>` | Fail when the run left more than *n* browsers, contexts or pages open, counted per opening line |
| `--max-new-leaks <n>` | Fail when more than *n* of those were never seen on the base branch |
| `--max-reused <n\|p%>` | Fail when the run reused more than *n* tests, or *p*% of its tests, from earlier passes ([pass reuse](/features/reuse-forecast#skipping-reusable-tests)) |
| `--require-executed <tags>` | Comma-separated; fail when a test carrying the tag was reused instead of executed. A reused test otherwise counts as passed for `--require-tag` and `--require-selection` |
| `--max-uncovered-changes <n>` | Warn when more than *n* changed files are [uncovered changes](/features/uncovered-changes): no test reached them (warn-only — never fails the gate) |
| `--min-patch-coverage <percent>` | Warn when fewer of the change's added and modified lines ran, in the head commit's [combined coverage](/features/combined-coverage) (warn-only — never fails the gate) |
| `--json` | Print the raw result as JSON instead of a summary |
| `-h`, `--help` | Show help |

The run source is resolved first-match-wins: `--run-id`, then `--from-file`, then `PIWI_OUTPUT_FILE`, then `./piwi-run.json`. The reporter removes its output file as a run begins, so a run that reached no dashboard leaves no file, never the id of an earlier run. At least one policy rule or warn-only flag is required. How each rule counts (retries, quarantined tests, a tag no test carries, a run with no resource report) is on the [CI merge gate](/features/merge-gate#what-fails-it) page, and so is the [JSON result](/features/merge-gate#the-verdict). The CI key's evaluations are stored, so [merges overriding a failed gate](/features/merge-gate#on-the-pull-request) are counted; a read-only key gets the verdict only.

## `report`

Print a [quality report](/features/quality-reports) from the dashboard, so a CI scheduler can post it every
week. It calls the report endpoint with the API key; the scope and the dashboard are the ones the
*Quality report* dialog offers.

```bash
npx @piwitests/reporter report --project checkout --period 7d --format md
```

**Exit codes:** `0` written · `1` written, and the verdict is at or below `--fail-on` · `2` no report.

| Flag | Description |
|---|---|
| `--server-url <url>` | Dashboard URL (env `PIWI_DASHBOARD_URL`, `.env`, the desktop app) |
| `--api-key <key>` | API key (env `PIWI_API_KEY`, `.env`) |
| `--project <names>` | Comma-separated project names or ids (default: every project the key can see) |
| `--period <period>` | `7d`, `30d` (default), `last-month`, `this-quarter`, `2026-08-01..2026-08-31`, … |
| `--compare <mode>` | `previous` (default), `year` or `none` |
| `--dashboard <name\|id>` | `executive` (default), `engineering`, `overview`, `team`, `gaps-digest`, or a saved dashboard's id |
| `--branch <names>` / `--environment <names>` | Narrow the runs (default: each project's default branch) |
| `--selection <key>` | Only the tests of this [selection](/features/test-selection) |
| `--owner <team>` | Only the tests this team owns; the `team` dashboard needs it |
| `--lang <en\|fr>` | Report language |
| `--format <fmt>` | `md` (default), `json`, `html`, `pdf`, `xlsx` |
| `--output <file>` | Write to a file instead of stdout (required for `pdf` and `xlsx`) |
| `--fail-on <tone>` | `bad`: exit 1 on a bad verdict; `mixed`: on a mixed or bad one |
| `-h`, `--help` | Show help |

## `coverage`

Upload another tool's coverage report of a commit to the dashboard, for [combined coverage](/features/combined-coverage):
the unit tests of a front end or a back end, from Cobertura or LCOV. The command reads each report as a stream,
resolves its paths against the checkout, keeps the files in the project's coverage scope and sends paths, line numbers
and git blob ids, with the commit's tracked files in scope. Uploads of one commit and suite merge, so shards upload
separately. When a newer commit has superseded this one on its branch (a CI job run again), the upload
still exits `0`, the summary says so in one line, and the dashboard keeps the commit's totals as they were.

```bash
npx @piwitests/reporter coverage upload "**/coverage.cobertura.xml" --suite unit-back
```

**Exit codes:** `0` uploaded · `1` nothing to upload (no report, or no file of the reports in the checkout) · `2` the upload could not be made.

| Flag | Description |
|---|---|
| `--suite <name>` | The suite the report covers, e.g. `unit-back` |
| `--kind <kind>` | `unit` (default) or `e2e`, for a backend's own run-level report |
| `--format <format>` | `cobertura`, `lcov` or `piwi` (a .NET test host's report, written at exit with `PIWI_COVERAGE_OUTPUT`); detected from the content when absent |
| `--root <dir>` | The directory the reports' relative paths start from |
| `--project <name\|id>` | Project (env `PIWI_PROJECT_NAME`, `.env`) |
| `--server-url <url>` | Dashboard URL (env `PIWI_DASHBOARD_URL`, `.env`, the desktop app) |
| `--api-key <key>` | API key (env `PIWI_API_KEY`, `.env`) |
| `--branch <name>` | The branch (env `PIWI_BRANCH`, the CI's, else git's) |
| `--dry-run` | Read and resolve the reports, print the summary, send nothing |
| `--json` | Print the summary as JSON |
| `-h`, `--help` | Show help |

Patterns are expanded by the command, so a quoted `**` works the same in every shell. Without `--root`, a relative path
is tried against the report's `<source>`, the current directory, the report's directory and its parent (Vitest writes
`coverage/` under its root), and the repository root; the first that names a file of the checkout wins, and the
summary counts the paths none did. An absolute path is taken under the repository root, and the `/_/` of a .NET build
with `ContinuousIntegrationBuild` is read as the repository root, in a path or in the `<source>` it is joined to.

Each file is named by the git blob of its content in the checkout. When `git hash-object` fails on a file, the command
says so on stderr and goes on: a changed tracked file is left out of the commit's inventory, a file git does not track
is sent without its blob.

## `select` / `run` {#select-run}

Resolve a saved [test selection](/features/test-selection) to the tests it matches. `select` prints the Playwright args (so you can compose them yourself); `run` executes `playwright test` with them. `run impact --base <ref>` runs the tests your working-tree diff impacts, down to the tests that ran the changed lines when tests record coverage ([line level](/features/change-impact#line-level)).

```bash
npx @piwitests/reporter select smoke
npx @piwitests/reporter run smoke -- --workers=4
npx @piwitests/reporter run impact --base origin/main
```

**Exit codes:** `0` ok · `1` the test run failed (`run` only) · `128` plus the signal's number when the runner stops
Playwright (`run` only; `143` for `SIGTERM`) · `2` could not resolve, or Playwright could not start.

| Flag | Description |
|---|---|
| `--server-url <url>` | Dashboard URL (env `PIWI_DASHBOARD_URL`, `.env`, the desktop app) |
| `--api-key <key>` | API key (env `PIWI_API_KEY`, `.env`) |
| `--project <name\|id>` | Project (env `PIWI_PROJECT_NAME`, `.env`) |
| `--format <fmt>` | `args` (`file:line`, default) · `grep` · `files`. `json` is `--json`, for `select` only |
| `--budget <duration>` | Cap total time, e.g. `5m`, `90s`, `300000` (ms) |
| `--shard <i/n>` | Keep only shard *i* of *n* (up to 1,000 shards), balanced by summed test duration and lock-aware: every holder of a [lock](/reference/test-metadata#test-locks) stays in one shard, which Playwright's own `--shard` would split, so a resolution whose tests share a lock carries a `split-lock` warning. `run` reports the shard to the dashboard (`PIWI_SHARD`), so the shards merge into one run |
| `--fail-fast` | Order the least-reliable tests first. It reorders and never drops, so a `--require-selection` gate still sees the whole set |
| `--base <ref>` | For `impact`: the ref to diff the working tree against (at most 5,000 changed files), fetched from its remote when a shallow checkout lacks it |
| `--strict` | Fail (exit `2`) instead of falling back when the dashboard cannot answer (`run` only) |
| `--pkg-runner <cmd>` | Package runner that starts Playwright in a project with no Playwright CLI of its own, and of the command `--json` prints (default `npx`) |
| `--json` | Print the full resolution as JSON (`select` only) |
| `--reuse` | Experimental, `run` only: [plan](#plan) the selection with pass reuse, then run only the tests the plan keeps. `full` plans the whole suite. Not with `--shard` |
| `--plan <id>` | Experimental, `run` only: run the tests of a stored [plan](#plan), or with `--shard` one shard of them |
| `--environment <key>` | Experimental, with `--reuse` or `--plan`: the [environment](/features/environments) the run reports (env `PIWI_ENVIRONMENT`, which `run` sets for Playwright): only passes of that environment are reused. With `--plan`, the plan's environment when none is named; a run naming another runs every test. The reporter's `environment` option, when the config sets it, wins over the variable: name the same one |
| `-h`, `--help` | Show help |

Pass extra Playwright arguments after `--`: `piwi run smoke -- --headed --workers=1`.

When the dashboard cannot answer (unreachable, too slow, a rate limit or an error of its own), `run` reuses the last
good resolution from `.piwi/selection-cache.json`, a folder that keeps itself out of git. An entry is keyed by the
`--project` value as written, the selection key and the flags that shape the resolution, so a project given by name is
found offline, and a name and an id for the same project are separate entries. With nothing cached, `run` runs the full
suite, and so does `run impact` when it cannot have the base. A run with `--shard` keeps no resolution, since the split
moves with the recorded durations: it then runs all of the suite, not a shard of it, as the other shards may be running
their part of the selection. Only an impact that widens, as it does for every shard, runs the shard Playwright cuts.
Under `--strict`, each of these exits `2` instead of falling back. A dashboard that answers and refuses is never a
reason to fall back: a selection or a project it does not have, or a key it does not take, exits `2`.

`select` prints one line, with an argument that holds a space or a shell character between double quotes. A shell does
not read quotes in a `$(…)`, so hand the line to a program that does, once `select` has succeeded: no argument at all
runs the whole suite.

::: code-group

```bash [Linux / macOS]
args=$(npx @piwitests/reporter select smoke --format grep) && echo "$args" | xargs npx playwright test
```

```powershell [Windows (PowerShell)]
$line = npx @piwitests/reporter select smoke --format grep; if ($LASTEXITCODE -eq 0) { Invoke-Expression "npx playwright test $line" }
```

:::

An impact that widens prints an empty line, on which the `xargs` of macOS starts nothing: `run impact` runs the suite
everywhere.

`run --shard` sets `PIWI_SHARD=<i/n>` for the Playwright process, which the reporter reports as the run's shard, so the
shard jobs of one pipeline merge into one [run](/guide/ci#sharding) and do not cancel each other's runs. Playwright gets
no `--shard` of its own, since the resolved tests are already the shard's. A `select` job that passes the printed
arguments to `playwright test` sets `PIWI_SHARD` itself, to the same `i/n` it gave `--shard`.

When `run` spawns Playwright and the target config has **no Piwi reporter**, it appends `--add-reporter @piwitests/reporter` so the run still reaches the dashboard — provided the installed Playwright is **1.63 or later** (the version that added the flag; it appends to the configured reporters rather than replacing them). It logs one line naming what it added. On older Playwright it logs that the reporter is not configured and runs as before. This trial append gives you results, traces and screenshots but not the [capture fixtures](/guide/capture-fixtures) or [`wrapConfig`](/guide/reporter#installing-via-wrapconfig) defaults — wire the reporter into the config (via [`init`](#init)) for the full set. A config that already lists the reporter is left untouched.

## `run declare` {#run-declare}

Record a CI job that failed before its tests reported: a dependency install, a build or a deploy that broke, so the reporter never ran. Run it in the job's failure step, and the dashboard records a run with no tests and the reason, then posts a failing [commit status, check run and comment](/features/pr-feedback#what-gets-posted) on the job's pull request. Nothing is recorded when the job's tests already reported a run, so the step can run on every failure: a run of the project and suite that began in the last day, on the same commit, under the job's instance id, or a sharded run under its pipeline's. The job's run that its global setup registered and that never began is cancelled, the declared run taking its place.

```yaml
- name: Tell Piwi the job failed before its tests
  if: failure()
  run: npx @piwitests/reporter run declare --reason "The build failed"
  env:
    PIWI_DASHBOARD_URL: ${{ vars.PIWI_DASHBOARD_URL }}
    PIWI_API_KEY: ${{ secrets.PIWI_API_KEY }}
    PIWI_PROJECT_NAME: my-app
```

**Exit codes:** `0` recorded, or nothing to record · `2` could not record: bad arguments or an unreachable dashboard.

| Flag | Description |
|---|---|
| `--reason <text>` | Why the job failed, shown in the comment, the status and the check run (required, at most 2,000 characters) |
| `--status <status>` | `failed` (the default), `timedout` or `interrupted`: the check run concludes `failure`, `timed_out` or `cancelled` (`neutral` with **Report a failing run as neutral** on) |
| `--suite <name>` | The suite the job runs, as the reporter's [`suite`](/reference/reporter-options) option names it (env `PIWI_SUITE`), so the status and check run take the suite's names |
| `--run-label <label>` | The run label the reporter uses, when its `runLabel` option sets one (env `PIWI_RUN_LABEL`): how a run of the job is found |
| `--server-url <url>` | Dashboard URL (env `PIWI_DASHBOARD_URL`, `.env`, the desktop app) |
| `--api-key <key>` | API key (env `PIWI_API_KEY`, `.env`), with `run:submit` on the project |
| `--project <name>` | Project name (env `PIWI_PROJECT_NAME`, `.env`) |
| `-h`, `--help` | Show help |

The run carries the job's commit, branch and CI build, read as the reporter reads them, and counts as a failed run everywhere a run does (notifications, the run list), never as a full run. Its reason is stored with secrets hidden, as a run's errors are. A job of a sharded run whose other shards reported leaves that run waiting for it: the run ends interrupted, and its pending status and check run say so.

The job's run is found by the instance id the reporter computes: from the run label, else the CI job's ids, else, on a CI the reporter cannot identify or outside CI, the machine's name. So run `declare` in the same job as the tests (on GitLab, in its `after_script`, which reads `CI_JOB_STATUS`, never in a `when: on_failure` job of its own), with `PIWI_RUN_LABEL` set for the whole job rather than for the test step alone: from anywhere else it finds no run and records one beside the job's. `run declare` is this command, so a saved selection keyed `declare` runs through [`select`](#select-run).

## `plan`

**Experimental.** Plan a run that skips each test whose code has not changed since it last passed, and print the
plan's id. Needs the pass reuse capability, which an administrator turns on in Settings. `<key>` is a saved or built-in
selection, or `full` for the whole suite. The dashboard names the commits of each test's newest reusable pass, `plan`
diffs the working tree against each one, and the dashboard keeps a test only when the change reaches its code. How a
test is decided, how long a plan lasts and which jobs may use it:
[Reuse forecast](/features/reuse-forecast#skipping-reusable-tests).

```bash
npx @piwitests/reporter plan full
npx @piwitests/reporter run --plan 42 --shard 2/4
```

In a CI matrix, one job runs `plan` and hands the id to the shard jobs. `run --plan` runs the plan's selection less
the reused tests, and the plan names only those, so a test the dashboard has not seen yet runs. With
Playwright 1.62 or later in the project, it sets `PIWI_PLAN` and `PIWI_PLAN_SKIP=true` for the reporter, which reads the
plan and skips each reused test itself, naming the run whose pass stands in for it; below 1.62, it passes Playwright's
`--test-list-invert` naming them. Each shard passes Playwright's own `--shard`. A run whose own arguments after `--`
choose no tests also passes `--pass-with-no-tests`, so a plan whose tests were all renamed or deleted runs none and
passes; one that chooses its own (a file filter, `--grep`, `--grep-invert`, `--last-failed`, `--only-changed`,
`--test-list`, `--test-list-invert`) fails as Playwright does when they match nothing. A shard that cannot use the plan
(expired, made at another commit, or a dashboard that does not answer) runs the whole suite, or exits `2` under
`--strict`; a shard whose reporter cannot read it runs the whole suite too. Each still reports its shard, so the shards
merge into one run. A key or a project the dashboard does not know exits `2`.

| Flag | Description |
|---|---|
| `--server-url <url>` | Dashboard URL (env `PIWI_DASHBOARD_URL`, `.env`, the desktop app) |
| `--api-key <key>` | API key (env `PIWI_API_KEY`, `.env`) |
| `--project <name\|id>` | Project (env `PIWI_PROJECT_NAME`, `.env`) |
| `--environment <key>` | The [environment](/features/environments) the planned run reports (env `PIWI_ENVIRONMENT`): only passes of that environment are reused |
| `--json` | Print the plan as JSON instead of its id |
| `-h`, `--help` | Show help |

**Exit codes:** `0` planned · `2` could not plan.

## `rerun`

Run the tests a [CI re-run](/features/ci-rerun) dispatched from the dashboard asked for,
in a GitLab, Bitbucket or Jenkins job. The dashboard hands the job its Playwright arguments in the `PIWI_RERUN_ARGS` variable,
each one double-quoted (`"tests/login.spec.ts:10" --project="chromium"`). `rerun` splits them as they were quoted,
without reading them through a shell, and starts `playwright test` with them, followed by any arguments given on its
own command line, after an optional `--`. The same command works on Linux, macOS and Windows runners.

```bash
npx @piwitests/reporter rerun --workers=2
```

`PIWI_RERUN_ARGS` set and empty runs the whole suite. Unset, the command fails instead: the job did not receive the
variable, and running everything would hide it.

A re-run names each test by its `file:line`, and each project it failed in with `--project`. A line names every test
declared on it: the copies a loop declares in several `describe` blocks all run.
[Tagged tests](/features/ci-rerun#tagged-tests) get one `--grep` over what Playwright greps, a test's titles and its
tags, ignoring case, so `@smoke` in a title and in the `tag` option both match. Each tag runs up to a space or the end,
after any character, as Playwright reads a tag from a title (`@example.com` in `emails user@example.com`); one of 60
characters, the most Piwi keeps of a tag, matches as a tag's start. **All of them** for `@smoke` and `@checkout` sends:

```text
--grep="^(?=[^]*@smoke(?=\s|$))(?=[^]*@checkout(?=\s|$))"
```

Every argument is double-quoted, and reads the same in bash, PowerShell, cmd and `rerun`.

| Flag | Description |
|---|---|
| `-h`, `--help` | Show help (as the first argument only; any other argument goes to `playwright test`) |

**Exit codes:** Playwright's own · `128` plus the signal's number when the runner stops Playwright (`143` for
`SIGTERM`) · `2` `PIWI_RERUN_ARGS` is unset or holds a quote left open, or Playwright could not start.

## `shards`

`shards merge` builds the next timings file of [balanced shards](/features/test-selection#balanced-playwright-shards)
from the records the shards of a run wrote (`shardTimings`), with no dashboard. It reads every shard record under the
folder, subfolders included (one per downloaded artifact), counts each shard by its latest attempt and adds each test's
final outcome to the previous file. A test keeps its last 20 executions: whether each passed at once, after a retry, or
failed, and the durations of those that passed or were skipped. A test no record named for 30 days is dropped. Records written outside CI count only with `--include-local`.

```bash
npx @piwitests/reporter shards merge piwi-shards --previous piwi-shards.json --out piwi-shards.json --check
```

It prints each shard's split, predicted and actual duration, and how far apart the slowest and the quickest shard
ended, also to the job summary on GitHub Actions (`$GITHUB_STEP_SUMMARY`), and checks the shards against each other: shards that split the run differently, read
different timings files, kept the same test, or kept fewer tests than they listed. A shard with no record is named, not
failed: its job failed already.

| Flag | Description |
|---|---|
| `--out <file>` | The timings file to write (required); it may be the `--previous` file |
| `--previous <file>` | The timings file the run read; missing or of another version, the new file starts empty |
| `--check` | Exit `1` when the check finds a problem, or no record to check; the file is written all the same |
| `--include-local` | Also read the records of runs outside CI |
| `-h`, `--help` | Show help |

**Exit codes:** `0` written · `1` written, and `--check` found a problem or no record · `2` the records folder or a file could not be
read or written.

## `probe`

Run the dashboard's [probe plan](/features/probes) and record what the suite noticed. `probe` fetches the (test, route, fault) pairs the dashboard wants checked, runs `playwright test` with the [capture fixtures](/guide/capture-fixtures) in probe mode — each fault injected at the network boundary, one per test — and posts the outcomes back. The run is stamped as a probe run, which the dashboard [never counts as a real run](/features/probes#what-a-probe-run-never-counts), and retries are forced off.

```bash
npx @piwitests/reporter probe --project my-app
```

| Flag | Description |
|---|---|
| `--server-url <url>` | Dashboard URL (env `PIWI_DASHBOARD_URL`, `.env`, the desktop app) |
| `--api-key <key>` | API key (env `PIWI_API_KEY`, `.env`) |
| `--project <name\|id>` | Project name or id (env `PIWI_PROJECT_NAME`, `.env`) |
| `--budget <n>` | Max pairs to probe this run (default the server's) |
| `-h`, `--help` | Show help |

Everything after `--` is passed to `playwright test`. A probed test fails by design when it notices the injected fault, so a non-zero Playwright exit is expected and is not a command error.

**Exit codes:** `0` the outcomes were recorded, or the plan is empty · `2` the plan could not be fetched, Playwright could not start, no outcome was recorded, or the dashboard did not take them · `128` plus the signal's number when the run is stopped (`143` for `SIGTERM`).

## `flake`

Run a [Flake Lab](/features/flake-lab) experiment on one flaky test, in the checkout you are in. `flake` fetches the
test's plan from the dashboard: a control arm with no condition, then one arm per suspect of its
[flake profile](/features/flaky-tests#suspects), most likely first. It runs the control, then each arm, one test at a
time with retries off and the [capture fixtures](/guide/capture-fixtures) in flake mode, and counts only the failures
whose error matches the test's failures in history. It prints each arm against the control with its verdict, and saves
the experiment on the test's Flakiness tab.

```bash
npx @piwitests/reporter flake 1842
npx @piwitests/reporter flake tests/checkout.spec.ts:42 --suspect 1
npx @piwitests/reporter flake verify 1842
git bisect run npx @piwitests/reporter flake verify 1842 --bisect
```

`<test>` is a test case id (the number in its dashboard URL) or a spec file and line, looked up in the project.
`flake verify` reruns the arm that last reproduced the test, and its control, until a matching failure appears or
enough runs pass to say the fix holds. `flake verify --bisect` runs that arm alone at the commit checked out, saves
nothing, and answers in the exit codes `git bisect run` reads, so a bisect can find the commit where the flake started.

| Flag | Description |
|---|---|
| `--suspect <n>` | Run only the arm of suspect `n`, its rank on the Flakiness tab |
| `--all` | Also run every condition at once when none reproduces alone |
| `--runs <n>` | Runs of the control and of each arm (default 10; `verify`: the number that proves the fix at the rate the arm reproduced) |
| `--budget <duration>` | Start no new arm after this long: `15m` (default), `90s`, `1h` |
| `--no-upload` | Keep the results off the dashboard, and give the runs none of the command's own connection flags. The plan still comes from the dashboard, or from `--plan` when it cannot be reached |
| `--plan <file>` | Read the plan from a file (a saved plan response, or the `plan` of the `plan_flake_experiment` MCP tool) and run it without the dashboard; implies `--no-upload` |
| `--bisect` | `verify` only: one bisect step, the reproducing arm alone with nothing saved; implies `--no-upload` |
| `--source <where>` | Where the lab ran, recorded on the experiment: `cli`, `ci` or `desktop` (default `ci` when `CI` is set, else `cli`) |
| `--json` | Print the arms, their counts, verdicts and p-values as JSON |
| `--server-url <url>` | Dashboard URL (env `PIWI_DASHBOARD_URL`, `.env`, the desktop app) |
| `--api-key <key>` | API key (env `PIWI_API_KEY`, `.env`) |
| `--project <name\|id>` | The Piwi project, for a `file:line` test (env `PIWI_PROJECT_NAME`, `.env`) |
| `-h`, `--help` | Show help |

An arm stops at 3 failures with the same error as in CI. It runs in batches of up to five repeats and its attempts are
counted in start order, cut after the third matching failure, since Playwright's `--max-failures` counts every failure.
An `alongside` arm runs both tests on two workers and keeps only the rounds where they overlapped; an `after` arm runs
both on one worker and keeps only the rounds where the other test ran just before.

**Exit codes:** `0` an arm reproduced the failure (`verify`: the fix held) · `1` nothing reproduced (`verify`: it still
fails, or there were too few runs to say) · `2` error: the plan could not be read, or an arm recorded no attempt of the
test. With `--bisect`: `0` good (no matching failure in the runs that prove it) · `1` bad (a matching failure) · `125`
skip (too few clean runs, or this commit could not run the arm) · `2` error: the plan could not be read. `128` plus the
signal's number when the lab is stopped (`143` for `SIGTERM`).

## `ai`

Manage committed natural-language [AI-step](/features/ai-steps) artifacts (`page.piwiLocator(...)` / `page.piwiRun(...)`). The LLM authors each entry once; CI replays the committed JSON deterministically with no model calls, so these commands are how you keep the committed set healthy.

```bash
npx @piwitests/reporter ai check
npx @piwitests/reporter ai resolve --grep "checkout"
```

| Subcommand | What it does |
|---|---|
| `check` | Scan committed entries for orphans, non-canonical files and duplicate templates. Read-only; exits `1` on errors (orphans, non-canonical or invalid files) — duplicate templates are reported as warnings and do not fail it |
| `resolve` | Author missing entries by running the suite in resolve mode against the configured authoring server (forces `--workers=1`). Needs `PIWI_DASHBOARD_URL` (plus `PIWI_API_KEY` when auth is on) and exits `2` without it |

| Flag | Applies to | Description |
|---|---|---|
| `--dir <name>` | `check` | Entry directory name per spec (env `PIWI_AI_DIR`, default `__piwi__`) |
| `--cwd <path>` | `check` | Root to scan (default: current directory) |
| `--json` | `check` | Emit findings as JSON |
| `--grep <re>` | `resolve` | Only author entries for matching tests |
| `--project <name>` | `resolve` | Author under one Playwright project (a resolve profile) |
| `--env K=V` | `resolve` | Extra env for the run (repeatable — flags/viewport profiles) |
| `--update-ai` | `resolve` | Re-author entries that already exist |

**Exit codes:** `0` clean (or `--help`) · `1` hygiene errors found · `2` bad arguments. `resolve` passes through the test run's exit code.

## `codegen`

Turn a [steps file](/reference/steps-format) into a Playwright spec. Piwi Picker's **Download .piwibug** saves one as
the `steps.json` of the [bug report file](/reference/bug-report-file) of a [recording](/features/record-actions): rename
the file to `.zip` to take it out. The spec is written for a test project: URLs on the recorded
site become paths, so your config's `baseURL` applies; each element uses the first of its recorded locators that the
[stability rules](/reference/locator-stability) call stable; and after each step that leads to another page, the spec
waits for that page's URL. Nothing is sent anywhere unless a project is configured.

```bash
npx @piwitests/reporter codegen steps.json --out tests/checkout.spec.ts --test-import ./fixtures
```

`codegen bug:<id>` reads the steps of a [bug report](/features/bug-reports) from the dashboard (`--server-url`) instead
of a file.

| Flag | Description |
|---|---|
| `--out <file>` | Write the spec to this file instead of printing it; an existing file is kept unless `--force` |
| `--force` | Replace the file `--out` names |
| `--body` | Print only the test's lines, to paste into an existing test, with the imports they need as comments |
| `--title <text>` | Test title (default: the steps file's own title) |
| `--test-import <mod>` | Module `test` and `expect` are imported from, such as your fixtures file (default `@playwright/test`) |
| `--absolute-urls` | Keep the recorded URLs instead of paths |
| `--no-url-checks` | Do not wait for each new page's URL |
| `--env-values` | Read every typed value from an environment variable named after its field (`E2E_EMAIL` for a field labeled Email) instead of writing it into the spec |
| `--fail` | Mark the test as expected to fail (`test.fail()`) |
| `--fail-reason <text>` | The reason written beside `test.fail()`, such as a ticket key |
| `--tag <tag>` | Add a tag; repeat for more (`@` is added when missing) |
| `--project <name\|id>` | Project (env `PIWI_PROJECT_NAME`, `.env`): its [function catalog](/features/test-functions) turns matching steps into calls to your own functions, and a locator your tests already use is preferred when it is not brittle |
| `--server-url <url>` | Dashboard URL (env `PIWI_DASHBOARD_URL`, `.env`, the desktop app) |
| `--api-key <key>` | API key (env `PIWI_API_KEY`, `.env`) |
| `--offline` | Do not contact the dashboard, even when one is configured |
| `-h`, `--help` | Show help |

Warnings go to stderr, one per step worth a look: a password read from the environment, an element with no locator,
or one whose best locator is brittle. A dashboard that cannot be reached only costs the catalog and the preferred
locators; the spec is still written.

**Exit codes:** `0` written or printed · `2` the steps file could not be read or checked, or the spec could not be
written.

## `preflight`

List the test locators a change breaks, before it runs: [Locator preflight](/features/preflight) explains what it
reads and how it matches. It diffs the working tree against a ref, compares the strings the diff removes or renames
with the project's locator index, and prints each broken chain with its tests, its call sites and its rewrite.

```bash
npx @piwitests/reporter preflight
npx @piwitests/reporter preflight --base @{upstream} --strict
npx @piwitests/reporter preflight --fix --run -- --workers=2
```

| Flag | Description |
|---|---|
| `--base <ref>` | Diff the working tree against this ref (default `HEAD`: uncommitted changes), fetched from its remote when a shallow checkout lacks it |
| `--branch <name>` | Compare with this branch's locator index (default: the project's default branch) |
| `--test-root <dir>` | Where call sites resolve (default: the directory of the nearest `playwright.config`) |
| `--locale <code>` | Translation files of this locale resolve keys first (default `en`) |
| `--fix` | Write the rewrites into the call sites whose line holds the string |
| `--run` | Run the tests that reach the changed files and the specs of the broken locators; Playwright arguments go after `--` |
| `--strict` | Exit 1 when a likely break is left unfixed |
| `--server-url <url>` | Dashboard URL (env `PIWI_DASHBOARD_URL`, `.env`, the desktop app) |
| `--api-key <key>` | API key (env `PIWI_API_KEY`, `.env`) |
| `--project <name\|id>` | Project (env `PIWI_PROJECT_NAME`, `.env`) |
| `--json` | Print the breaks, their call sites, the edits and the impact as JSON |
| `-h`, `--help` | Show help |

The index is cached in `.piwi/locator-index.json` per dashboard, project and branch, and used when the dashboard
cannot be reached.

**Exit codes:** `0` ok, breaks or not · `1` a likely break left unfixed with `--strict`, or `--run`'s tests failed ·
`2` the index could not be fetched and there is no cached copy, or the diff could not be read.

## `bug`

Get a [bug report](/features/bug-reports)'s failing test from the dashboard, written with the project's
[generated specs settings](/features/bug-reports#the-failing-test): `test.fail()` while the bug exists, `@bug`, and
`piwi:bug <id>` so the report follows its runs. Printed by default; `--write` puts it in the project's bugs folder
(`tests/bugs` unless the project names another) and runs it once with `playwright test`, so you see the bug reproduce
before you fix it.

```bash
npx @piwitests/reporter bug 37 --write
```

| Flag | Description |
|---|---|
| `--write` | Write the spec to the project's bugs folder (from the repository root), then run it once; a path the dashboard gives outside the repository, or not to a spec file, is refused: use `--out` |
| `--out <file>` | Write it to this file instead, then run it once; its test import is written for that file's folder |
| `--no-run` | With `--write` or `--out`: write it without running it |
| `--force` | Replace an existing file |
| `--run-mode` | The spec without `test.fail()`, as a reproduction runs it |
| `--server-url <url>` | Dashboard URL (env `PIWI_DASHBOARD_URL`, `.env`, the desktop app) |
| `--api-key <key>` | API key (env `PIWI_API_KEY`, `.env`) |
| `-h`, `--help` | Show help |

**Exit codes:** `0` printed or written, and when run, the test failed on the bug as `test.fail()` expects · `1` the run
did not: the bug may be fixed, or a step no longer matches the page · `2` the report could not be read, the file
could not be written, or Playwright could not start or was stopped by a signal.

## `mcp`

Serve the run tools of this machine to a coding agent, as one MCP server over stdio: the runs of every editor with
Piwi (whose runs are served to agents) and of the [desktop app](/features/desktop), under one entry for every
repository. It finds each editor's server in the editors' discovery files, and the desktop app's in its own, once the
app's server proved it holds the token there. It holds no run logic: `run_list` asks every host and names each run's
host, `run_start` goes to the editor whose workspace holds the spec, else to the desktop app, which runs a spec of a
folder it links to a project, and every other tool goes to the host of its `run`; a host that does not answer is named
in the answer. See [Run control for agents](/features/agent-run-control).

A relative `file` of `run_start` is read against the agent's working directory, else against each editor's workspace
folders and the desktop app's linked folders, and a spec reached through a link goes to the editor under its own folder. Each host is named with its first
folder (`Visual Studio Code (shop)`), and an agent's cancel of a call reaches its host. `@latest` runs the newest
reporter, whichever version a repository installs; name a version in its place to run that one alone. It ends as the
agent closes its standard input: a call still under way has a second to answer, then its host hears it cancelled.

::: code-group

```bash [Linux / macOS]
claude mcp add --scope user piwi-runs -- npx -y @piwitests/reporter@latest mcp
```

```powershell [Windows (PowerShell)]
claude mcp add --scope user piwi-runs -- cmd /c npx -y @piwitests/reporter@latest mcp
```

:::

| Flag | Description |
|---|---|
| `--verbose` | Say on stderr which hosts are found, why the desktop app is left out, and each host that does not answer or refuses a request, with the reason |
| `-h`, `--help` | Show help |

**Exit codes:** `0` the agent closed its standard input, or is gone · `2` an unknown argument.

## `runs`

Run the suite once in the [Runs window](/features/desktop-runs-window#without-the-desktop-app): every worker's page
live, the run's timeline and each worker's CPU and memory, in a project that installs nothing of Piwi. The window and
its server are `@piwitests/server`'s. The command loads it from the project, and when the project does not install
it, asks in a terminal before fetching it with `npx` at the reporter's version; outside a terminal it prints that
command and exits with `2`. It runs `playwright test` once, with every other argument passed through, on a copy of
the config written beside it for the length of the command. The copy loads the reporter and its capture fixtures by
path, so nothing goes in `package.json`. The window is an app window of the project's Playwright Chromium (install it
with `npx playwright install chromium`), and needs a display: on a machine without one, run the command under
`xvfb-run`. It stays open after the run until you close it or press Ctrl+C. When nobody attends the command, under CI
or with neither its output nor its errors going to a terminal, no failure waits and the window closes with the run;
`PIWI_EDITOR=on` attends it outside CI.

While the [desktop app](/features/desktop) runs, the run goes to the app instead: its Runs window opens as the run
begins, the results go where the reporter sends them (the app, unless the project names another server or turns the
desktop app off), and the command starts no server and no window of its own. A run the reporter would not hand to the
app keeps a window of its own: under CI, with `PIWI_EDITOR=off`, Playwright's Inspector, `--debug` or `--ui`, or when
another program started it with a run channel of its own.

```bash
npx @piwitests/reporter runs --project chromium
```

| Flag | Description |
|---|---|
| `-c`, `--config <file>` | The Playwright config, or its folder (default: `playwright.config.*` in the working directory) |
| `--no-desktop` | Open a window of its own even while the desktop app runs |
| `-h`, `--help` | Show help |

Ctrl+C and a termination signal end the run, its window and its server, and the prompt returns once they have. A
command killed outright leaves no server either.

**Exit codes:** the run's own exit code (`1` when tests failed) · `2` nothing ran: the server is not installed and no
terminal could ask, or the server, the window or Playwright did not start · `130` Ctrl+C before the run, or 128 plus
the number of another signal.

## Related

- [Getting started](/guide/getting-started) — `init` in the setup flow
- [CI & sharding](/guide/ci) — `gate` in a CI job, and the run output file
- [Test selections](/features/test-selection) — what `select` / `run` resolve
- [AI steps](/features/ai-steps) — the authoring/replay lifecycle `ai` manages
- [Flake Lab](/features/flake-lab): the experiments `flake` runs and how their verdicts read
- [Agent skills](/features/agent-skills): what `skills` installs and what each skill does

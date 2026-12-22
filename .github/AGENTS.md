# CI workflows: agent instructions

Rules for `.github/`: the GitHub Actions workflows, the composite actions they share, and Dependabot. What each file
does, how `ci.yml` picks the jobs of a change, and what Dependabot updates: [`ARCHITECTURE.md`](ARCHITECTURE.md). The
design record these rules follow, with its measurements: [`adr/ci-workflows.md`](../adr/ci-workflows.md).

## Conventions

- **One required check.** A new check is a job of `ci.yml` (or a reusable workflow it calls) listed in the `needs` of
  `CI result`, never a separate required check. A job skipped by its `if` counts as passed, but a workflow its `paths`
  filter never started stays pending: gate jobs on `needs.changes.outputs.*`, not workflows on `paths`.
- **`CI result` names the results it accepts, `success` and `skipped`, never the ones it refuses**: GitHub has more of
  them than it documents, such as `abandoned`, a job with a leg it found no machine for
  (`apps/application/tests/unit/ci-workflows.test.ts`).
- **A job that runs on some events and not others is never a required check of the same name** in another run on the
  same commit: branch protection reads the latest run of a check. `pr-lint.yml` runs every job on every event for this
  reason.
- **Node through `setup-workspace`.** The version comes from the root `.node-version`. A job names another version only
  to test a floor (`engines`, Node 22), a bundled runtime (the desktop's: the root `Dockerfile`'s Node, read by
  `apps/desktop/scripts/node-version.mjs`) or the Node of Playwright's own images (Node 26, a package smoke leg).
  `npm ci` runs with `--prefer-offline --no-audit --fund=false`.
- **Playwright's headless shell is cached by Playwright version** (`playwright: shell`), and saved as soon as it is
  installed, so the cache holds the shell alone. The full Chromium build (`playwright: full`) is installed on every run:
  the workflows that use it run on pull requests, where a cache serves its own pull request alone, or once a night
  (`nightly-showcase.yml`), where a cache would rarely outlive the night.
- **Every test job of the checks builds the reporter and installs the full Chromium build** (`app-unit`, `reporter`,
  `packages` in `ci.yml`), after the shell's cache is saved. Two specs that drive a real run through the built reporter
  skip without them rather than fail: the dashboard's `desktop-runs-run.test.ts` and the editor service's
  `agent-run.test.ts`.
- **Least privilege.** `permissions: contents: read` at the top of every workflow, anything more on the job that needs
  it. A job that calls a reusable workflow grants the permissions its jobs ask for: a called job asking for more fails
  the run. `id-token: write` only where a step uses it (npm provenance, Visual Studio Marketplace Trusted Publishing).
- **A pull request from a fork runs `ci.yml` with a read-only token.** A comment that must reach those pull requests
  goes in an artifact, posted by a `workflow_run` workflow (`perf-comment.yml`, which finds `ci.yml` by its `name`)
  that checks out nothing, interpolates no artifact or head field into a script, and posts only on an open pull
  request whose head is the measured commit. The coverage comments of `app-coverage` and `reporter` post from `ci.yml`,
  so they reach same-repository pull requests only.
- **Publish only from a release tag.** A publishing step runs when `github.ref` is a `v*` tag (`TAG_BUILD`), or `main`
  for the `edge` image. Anywhere else the workflow builds and packs, so a pull request can run it.
- **Publishing secrets reach a release tag only.** A `reusable-publish-*.yml` declares the secrets it uses
  (`on.workflow_call.secrets`), and `release.yml` passes each one only when `github.ref` is a `v*` tag, never through
  `secrets: inherit`: a pull request's dry run gets none. A step that runs project code with a signing key (the
  JetBrains `signPlugin`, the Tauri updater key) runs on a tag only. The publishing jobs of a tag run in the `release`
  environment (`environment: ${{ startsWith(github.ref, 'refs/tags/v') && 'release' || '' }}`), whose protection rules
  and secrets are set in the repository settings.
- **The npm, NuGet, VS Code and browser extension jobs that publish build nothing.** A first job installs, builds and
  packs with no credential; the one in the `release` environment takes its artifact and installs, with no install
  script, only the tools it publishes with (`.github/store-tools` for the browser stores).
  `apps/application/tests/unit/ci-credentials.test.ts` checks them.
- **A checkout keeps no token**: `persist-credentials: false` on every `actions/checkout` (same test). A step that needs
  the token gets it in its own `env`.
- **A release PR skips the checks only while it is a release alone.** `changes` in `ci.yml` runs the base branch's
  `scripts/check-release-diff.mjs` on it: never decide it from the branch name, which anyone who can push chooses.
- **The Visual Studio Marketplace trusts `release.yml` in the `release` environment.** `reusable-publish-vscode.yml`
  publishes with `vsce publish --oidc` and no token, so renaming either workflow file or the environment means updating
  the publisher's Trusted Publishing policy. Every run of `release.yml` can mint an OIDC token: the policy's
  environment, which deploys from `v*` tags only, is what keeps a pull request's run from publishing.
- **`.github/` and `commitlint.config.js` are owned by their maintainer** (`CODEOWNERS`): a change to either needs
  their review. The `commitlint` and `title` checks read the rules from the pull request's own `commitlint.config.js`.
- **The `title` job installs what `commitlint.config.js` loads, from `package-lock.json`.** A package the config names
  (an `extends`, a parser preset, a plugin, a formatter) goes in `PACKAGES` of `scripts/commitlint-title.mjs`, which
  fails on a name it does not list.
- **The GHCR image name is fixed.** It is `ghcr.io/piwitests/platform` (`REGISTRY` and `IMAGE_NAME` in
  `reusable-publish-container.yml`), never derived from `github.repository`: users pull it by that name, and a registry
  does not redirect when the repository is renamed.
- **A release becomes GitHub's latest only once the desktop app's installers are attached.** Both apps' updaters read
  their manifests from `releases/latest/download/`, and the download links open `releases/latest`.
  `release-please.yml` marks the previous release the latest again as soon as it creates one, and the `latest` job of
  `reusable-publish-desktop.yml` marks the new one once every desktop leg has uploaded, when its tag is the newest.
  Piwi Runner's legs (`reusable-publish-runner.yml`) and its `latest-runner.json` hold nothing back: a failed Runner leg
  leaves the latest release without that package until it is re-run. tauri-action gets the release's id, never its
  tag: given a tag, it rewrites the release's name and empties its body.
- **A step that publishes to a store is named `Publish to <store>`, and a new target of `release.yml` joins the `needs` of its `result`
  job**: `scripts/release-result.mjs` tells a store that failed, or that was skipped for want of its secrets, by them
  (`ci-workflows.test.ts` checks the `needs`).
- **The bundled server fits Windows' MAX_PATH.** The installers fail on a file whose installed path is longer than 259
  characters, so `ci.yml`'s `build` job runs `apps/desktop/scripts/check-path-lengths.mjs` on the server it builds. The
  usual cause is a dependency installed in two versions, one nested under the other.
- **The editor extensions' changelogs are written at publish time, never committed.** `scripts/ide-changelog.mjs`
  derives them from the `ide` entries of the root `CHANGELOG.md`, which it reads and never rewrites (how each publish
  workflow uses it: [`ARCHITECTURE.md`](ARCHITECTURE.md#editor-extension-changelogs)).
- **An X server runs with `-noreset`** (`xvfb-run -a -s "-screen 0 <size> -noreset"`, or `Xvfb … -noreset`): without
  it the server resets as its last client leaves, and a browser connecting then exits ("Missing X server or $DISPLAY").
  `apps/application/tests/unit/ci-x-server.test.ts` checks the workflows and composite actions.
- **The E2E shards split the suite from a timings file, named by `E2E_SHARD_TIMINGS`, never a `PIWI_*` variable**,
  which the suite's own reporter runs would inherit (`apps/application/playwright.config.ts`). `changes` freezes the
  newest file main saved per backend (`timingsKey`), `timings-file` restores it once and hands it to the shards and
  `shard-timings` as an artifact (none restored, Playwright splits the suite), and `shard-timings` merges the records
  with `--check` and saves the next file on pushes to main only. Never restore the cache in a shard: shards that read
  different files split the suite differently.
- **Bounded.** `timeout-minutes` on every job, about three times its usual duration.
- **Actions pinned by commit.** Every `uses:` of an action outside this repository names the full commit SHA of a
  release, with its tag in a trailing comment: `uses: actions/checkout@<sha> # v7.0.1`. Dependabot moves the two
  together. Resolve a SHA with `git ls-remote https://github.com/<owner>/<repo> refs/tags/<tag>` (the `^{}` line of an
  annotated tag). An action followed by branch, such as `dtolnay/rust-toolchain`, is pinned to that branch's commit,
  with its inputs named.
- **Readable.** A `name` on every step, and a `name:` on every workflow that says what it does.
- **Superseded pull-request runs cancelled.** A workflow that runs on pull requests has
  `concurrency: { group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}, cancel-in-progress: true }`
  (`release.yml` and `ci.yml` cancel their pull-request runs only, never a tag's or `main`'s). A reusable workflow has
  none: there `github.workflow` is the caller's name, so its group would collide with the caller's and cancel the run.
- **A run of `ci.yml` on `main` answers for every push since the last one that passed**: pushes that land during a run
  give way to the latest, and a failed run may hold jobs that never started, so `changes` compares with the last commit
  whose run passed, never with the commit before the push.
- **Artifacts expire.** An explicit `retention-days` on every artifact: 1 day for the ones jobs hand to each other, 3
  for `release.yml`'s server bundle, which **Re-run failed jobs** needs in the following days, and for `ci.yml`'s blob
  reports, 7 for the packages a maintainer uploads to a store by hand when its publish fails (the packages and
  installers of the `reusable-publish-*.yml`) and for the E2E reports, 14 for the perf and nightly results.
- **Comments state the rule** the workflow follows, as everywhere in the repository (see the root `AGENTS.md`).

## Checking a change

- Run `actionlint` before pushing (`pr-lint.yml` runs it on every pull request):
  `docker run --rm -v "$PWD:/repo" -w /repo -e SHELLCHECK_OPTS=--severity=warning rhysd/actionlint:1.7.12 -color`.
  It runs shellcheck on the `run` scripts, at the warning level.
- A change under `.github/workflows/` or `.github/actions/` runs every job of `ci.yml` on its pull request, which
  exercises it. A change to `release.yml` or a `reusable-publish-*.yml` also runs `release.yml` on its pull request:
  every target builds and packs, and nothing is published.
- **The other workflows never run on a pull request** (`docs.yml`, `edge.yml`, `release-please.yml`,
  `release-notes.yml`, `live-jira.yml`, `nightly-vscode.yml`, `nightly-showcase.yml`, `playwright-next.yml`, and
  `perf-comment.yml` and `retry-unstarted.yml`, which run from the default branch only): actionlint is the only check a
  change to them gets before it merges, with `perf-suite.test.ts` for `perf-comment.yml`'s marker and the workflow name
  it follows, and `ci-workflows.test.ts` for the names `retry-unstarted.yml` follows.

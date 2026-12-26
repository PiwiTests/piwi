---
name: run-app
description: Use when you need to see a UI or server change working in the real Piwi dashboard, not just in tests. Launches it locally with seeded sample data, screenshots any route, measures the failure pages against their budgets, finds seeded ids, and stops it again: the verified commands and pitfalls, so the setup is not rediscovered.
---

# Run the dashboard locally

Use this whenever you need to _see_ a change working: a screen, a flow, an API response. It is the
tested sequence: follow the commands as written rather than improvising with `nuxt dev` and a
hand-rolled Playwright script, which run into the pitfalls listed at the end.

Everything runs from `apps/application/`. Node 24+, dependencies installed (`npm ci` at the
repository root).

## Look at one page (the common case)

One command boots a throwaway dev server on port 3050, creates and seeds the dev database on the
first run, opens the route, waits for hydration and for the page to settle, screenshots it into
`.screens/` (gitignored) and tears the server down:

```bash
npm run app:screens -- --route /test-run-cases/1140 --expand --height 2400
```

- `--expand` unfolds the collapsed cards first (console, network, test source and the other evidence cards
  start folded). It leaves the More ways to fix sections as they are: each opens in a side panel from its
  button, so open the one you want in a scene's `run`.
- `--height` is how you see more of a page: the dashboard scrolls inside a panel, so a full-page
  screenshot of the document only ever shows one viewport. Use 2000–3000 for a detail page.
- `--width` sets the viewport width (default 1280; the height defaults to 860), `--name` the file stem.
- Add `--url http://localhost:7494` to drive a server you already have running instead of booting one.

Then read the image (`.screens/route-<slug>.png`). A blank or half-loaded frame means the wait
was cut short, not that the page is empty: retry once before concluding anything.

The registered scenes (`npm run app:screens -- --list`) are the same machinery with curated routes and
viewports; add one when a change adds or visibly reworks a screen (see the "Feature screenshots" rule
in `apps/application/app/AGENTS.md`).

## Keep a server running (iterating on a change)

```bash
npm run app:seed:dev        # sample data into .data/piwi.db; creates and migrates the DB if needed
npm run app:dev:bg          # dev server on http://localhost:7494, detached, waits until ready
```

- Nuxt HMR picks up edits; there is no need to restart per change. Compile errors show up in
  `.data/dev-server.log`, not in the browser. Restart only when the server crashes or you touch
  `nuxt.config` or a server plugin.
- `app:seed:dev` is idempotent: a row already present is skipped. To refresh stale rows, stop the server, delete
  `.data` and run it again.
- `app:seed:dev` also moves each seeded `demo/…` media row under its project's folder
  (`project-<id>/demo/…`, the only paths `/api/files/` serves) and copies the committed evidence media
  (`public/demo/{screenshots,traces,videos}`) there, so the failure pages serve the real screenshot,
  trace and video instead of a broken image. Re-running it repairs a database whose media rows still
  point at `demo/…`, or a storage folder wiped since.
- The Playwright E2E config reuses a server already on port 7494 (`npm run app:test -- <spec>`), so one
  background server serves both your screenshots and the specs.
- Capture against it with `npm run app:screens -- --route <path> --url http://localhost:7494`.
- Stop it with `node scripts/dev-server.mjs --stop`, whatever its port (the pid and the port are recorded in
  `.data/dev-server.pid`). Seeding needs the server stopped: SQLite holds a lock.

## Check an API or find an id

Every seeded run carries its cases, and every seeded failure cluster has failing executions; project #2
(`api-integration`) owns clusters 3 and 4. Query a real id rather than guessing one:

```bash
curl -s localhost:7494/api/health
curl -s "localhost:7494/api/test-run-cases/1140" | head -c 800
node scripts/db-query.mjs "select id, status from test_runs_cases where status='failed' order by id desc limit 5" --json
```

Authentication is off on a plain dev server, so no key is needed. To report a run by hand:

```bash
curl -X POST http://localhost:7494/api/test-runs/submit -H "Content-Type: application/json" -d '{"projectName":"my-project","status":"passed","startTime":"2024-01-01T12:00:00Z","duration":120000,"totalTests":10,"passedTests":9,"failedTests":1,"skippedTests":0,"testCases":[{"title":"should login","status":"passed","duration":1500,"location":"tests/login.spec.ts:10:5"}]}'
```

## Measure the failure pages' legibility

```bash
npm run app:measure -- --url http://localhost:7494        # against a running server
npm run app:measure -- --check                            # seeds .data/measure/, boots a server, exits 1 on a breach
npm run app:measure -- --build .output --check            # the same on a production build, as CI runs it
npm run app:measure -- --json                             # one object per route, with its budgets
```

`measure-detail-pages.mjs` reads the execution page (`/test-run-cases/:id`) and the failure
cluster page (`/failure-clusters/:id`) after hydration, a bounded settle and the page's last API
answer. Inside the detail panel it reports:

- the scroll offset of each named block, in reading order: the header and the situation block's lines
  (the history among them), the cluster's occurrences trend and activity, the fix the next step points
  at, More ways to fix, what changed and the affected tests, then the evidence, last (the list is
  `POSITION_LABELS` in the script), and the panel's total scroll height;
- the controls of the navbar and the situation block, and the interactive controls above the fold,
  split into navbar, situation block and below;
- the solid primary buttons and help hints above the fold, the open code blocks and their height,
  and the word count;
- the active evidence tab, the Most likely grade, the Next step's action and how far below its
  button the content it copies sits, and the text styles of the situation block.

A control counts when the reader sees it and Tab reaches it: one shown on hover or focus only (the
chooser beside an Open in IDE link) does not, nor does a disabled one, and a row with one keyboard stop
(the History strip, a tab list) counts once.

Each route then gets a verdict against the budgets of `scripts/lib/detail-page-budgets.mjs`, set
at 1280×800 (any other viewport reports without verdicts): at most 15 text styles on the execution
page's block and 13 on the cluster page's, at most 29 controls in the navbar and the situation
block on the execution page and 25 on the cluster page's, at most one solid primary button above the fold, and a Next step that copies a code change
(`copy-git-apply`, `copy-locator`) shows that change in the block. The controls below the block
that reach the fold (More ways to fix, the evidence card's tabs, the affected tests) are reported, not
budgeted; the History line's strip (one keyboard stop) and its last-pass link are in the block and count. The script finds the action by `data-next-action` and the content by `data-copies`, never
by a label. The report ends with every breach; `--check` exits 1 when there is one, and a route that
answers an error fails it too. CI runs `--build .output --check` on the shared build (`Failure page
budgets`).

Default routes: the executions and clusters `DEFAULT_ROUTES` names in `scripts/lib/detail-page-budgets.mjs`. `--routes`
overrides them, `--width`/`--height` the viewport, `--port` the port of the server it boots (3060, off
the 3050 of `app:screens`, so both can run side by side). It refuses a port something already listens on.

Without `--url` it seeds a throwaway database in `.data/measure/` from the demo seed (regenerating
`public/demo/seed.sql` first when it is missing or no longer matches `seed.version.json`) and boots its own server
(a dev server, or with `--build <dir>` the production build in that directory) on it with no AI
provider, no issue tracker, no authentication and the default storage and locale, whatever your
shell or `.env` sets, so two runs give the same numbers whatever your machine holds; this is the run
to quote in a PR. With `--url` the report says it measured that server's own data: a dev database
with a connected issue tracker, an AI provider or extra links counts differently, and the budgets do
not cover that state.

## Seeded entry points

The seed is generated deterministically from `scripts/generate-demo-seed.mjs`. Its ids move when the
generator adds or reorders rows, so they are named once in `shared/demo/demo-refs.mjs`, which the docs
examples, the guide anchors, the tour and the screenshot scenes read. Print the current values from
`apps/application/`:

```bash
node -e "import('./shared/demo/demo-refs.mjs').then((m) => console.log(m))"
```

| Want to see                                                                                                              | Route                                                         |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| A failing execution with screenshot, source, locators, console, network                                                  | `/test-run-cases/<DEMO_EXECUTIONS.payTimeoutLatest>`          |
| A broken locator (a strict-mode violation) with ranked replacements                                                      | `/test-run-cases/<DEMO_EXECUTIONS.buttonStrictMode>`          |
| A cluster with a stored, fix-verified AI diagnosis                                                                       | `/failure-clusters/<DEMO_CLUSTERS['users-table-page-size']>`  |
| A cluster whose field label was renamed: healing recommends the locator that survived, and the Next step copies the edit | `/failure-clusters/<DEMO_CLUSTERS['checkout-email-renamed']>` |
| A run with failure clusters and a workers timeline                                                                       | `/test-runs/<DEMO_RUNS.checkoutFailing>`                      |
| A run's Changes tab: a new failure, slower and faster tests against a baseline                                           | `/test-runs/<DEMO_RUNS.checkoutChanges>?tab=changes`          |
| A project with flaky tests, quarantine and performance tabs                                                              | `/projects/1`                                                 |
| A test case's history across runs                                                                                        | `/test-cases/<DEMO_TESTS.creditCard>`                         |
| An execution's History line                                                                                              | `/test-run-cases/<DEMO_EXECUTIONS.payTimeoutLatest>`          |
| An execution that passed on retry                                                                                        | `/test-run-cases/<DEMO_EXECUTIONS.darkModePassedOnRetry>`     |
| A test that did not run (the run hit its max failures)                                                                   | `/test-run-cases/<DEMO_EXECUTIONS.darkModeDidNotRun>`         |

AI is not configured on the dev server: the diagnosis panels show their "not configured" state, and
clusters without a stored title fall back to the deterministic one.

## Pitfalls

- **Do not wait for `networkidle` without a timeout.** The run, execution and notification surfaces
  hold a Server-Sent Events stream open, so the network never goes idle. The screens script waits for
  `domcontentloaded`, Nuxt hydration and a bounded settle instead (`waitForHydration` and `settlePage` in
  `scripts/lib/page-waits.mjs`); reuse them if you script Playwright yourself.
- **`fullPage: true` does nothing useful here.** The document does not scroll; the panel does. Use a
  tall viewport or screenshot the panel element.
- **A route compiles on its first hit** in dev mode: allow a 90 s navigation timeout the first time. A spec whose
  first test times out on a page that renders is that compile: rerun it against the warm server before reading it as
  a regression.
- **A throwaway server needs its port free.** `app:screens` boots on 3050 and `app:measure` on 3060;
  both refuse a port something already listens on, since `nuxt dev` would quietly bind another one and
  the script would then drive the server that was already there. Stop it, or give `app:measure` a
  `--port`.
- **Seeding and migrations need the server stopped** (`node scripts/dev-server.mjs --stop` first).
- **`npm run app:seed:demo` rewrites `public/demo/seed.version.json`.** Revert it (`git checkout --`)
  unless you changed the generator on purpose. `app:screens`, `app:measure` and `app:seed:dev` regenerate a missing or
  stale `seed.sql` without touching it.
- **Never start `nuxt dev` in the foreground of a tool call**: it blocks until the call times out.
  `app:dev:bg` exists for that reason.
- **`PIWI_DEMO_MODE=true` is not a dev-server flag.** To verify the demo itself, build it:
  `npm run app:generate:demo && npm run app:check:demo:runtime`.
- Screenshots and dev data live under `.screens/` and `.data/`, both gitignored; never commit them.

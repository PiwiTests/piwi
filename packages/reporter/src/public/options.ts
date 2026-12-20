export type { PlaywrightTestConfig } from '@playwright/test';

/**
 * Playwright shard info — mirrors `config.shard` shape.
 *
 * Internal shape: it is NOT re-exported from the package entry point, but it
 * lives here next to the configuration types because it describes the same
 * `config.shard` surface the options come from. May move to `types/wire.ts`.
 */
export interface ShardInfo {
  current: number;
  total: number;
}

/**
 * Options for configuring the Piwi reporter.
 *
 * Piwi options only — the Playwright config belongs in `defineConfig` (i.e. in
 * `wrapConfig`'s first argument). These go in `wrapConfig`'s second argument or
 * in the reporter entry's options (`['@piwitests/reporter', { … }]`).
 */
export interface PiwiDashboardOptions {
  // ── Connection ─────────────────────────────────────────────────────────────
  /** Explicitly enable or disable the reporter. Defaults to `true` when `serverUrl` is set. Set to `false` to disable even if `serverUrl` is provided. */
  enabled?: boolean;
  /**
   * URL of the Piwi server: a whole `http://` or `https://` address. Any other value leaves the reporter
   * off, with a warning.
   */
  serverUrl?: string;
  /**
   * When results go to the Piwi desktop app running on this machine instead.
   * `'fallback'` uses the app only when nothing sets a server: no `serverUrl`,
   * no `apiKey`, and neither `PIWI_DASHBOARD_URL` nor `PIWI_API_KEY`.
   * `'prefer'` uses it whenever it is running and the run is not on CI, even
   * with `serverUrl` set, so local runs land in the app while CI runs, and
   * local runs with the app closed, go to `serverUrl` with its credentials.
   * `'off'` never sends it results; a run started in a terminal in a folder it
   * links still follows its window, unless `PIWI_EDITOR=off`. Defaults to
   * `'fallback'`. `PIWI_DESKTOP_APP`
   * overrides this option, so setting it to `off` for one run sends that
   * local run to `serverUrl`.
   */
  desktopApp?: 'prefer' | 'fallback' | 'off';
  /** Name of the project to report results under. Defaults to `'default-project'`. */
  projectName?: string;
  /** Optional description of the project */
  projectDescription?: string;
  /**
   * Time budget (ms) for the reporter's end-of-run work: delivering the last
   * live events, uploading the remaining traces and attachments, and submitting
   * the run. The uploads stop a minute before it ends (a quarter of a shorter
   * budget), so a streamed run is still finished. When it runs out, the
   * reporter stops waiting for the dashboard and saves the run's results
   * locally; the next run for the project uploads them, without traces or
   * attachments. Defaults to `900000` (15 minutes). Set to `0` for no limit.
   * Can also be set with `PIWI_SUBMIT_TIMEOUT`, in milliseconds too: a value
   * that is not a number (`15m`) is ignored, with a warning.
   */
  submitTimeout?: number;

  // ── What gets uploaded ─────────────────────────────────────────────────────
  /** Upload trace files to the dashboard. Defaults to `true`. */
  uploadTraces?: boolean;
  /**
   * Upload the HTML report Playwright's `html` reporter writes during the run, from its `outputFolder` (or
   * `PLAYWRIGHT_HTML_OUTPUT_DIR`); a report an earlier run left there is never uploaded. Defaults to `true`.
   */
  uploadReport?: boolean;
  /** Upload each test's trace and attachments as soon as the test finishes (streaming mode only). Defaults to `true`. */
  liveFileUploads?: boolean;

  // ── What gets captured ─────────────────────────────────────────────────────
  //
  // Note the dependency: `collectPerformanceMetrics` is a master switch for the
  // three `capture*` toggles below it. Setting it to `false` forces
  // `captureLocators`, `capturePageState` and `captureServerTraces` off too,
  // because the reporter discards their data in that case — it is the one
  // option here that silently disables others. `collectScmInfo` and
  // `collectCiInfo` are independent of it.
  /** Auto-collect git commit, branch, author. Defaults to `true`. */
  collectScmInfo?: boolean;
  /** Auto-collect CI environment info. Defaults to `true`. */
  collectCiInfo?: boolean;
  /**
   * Record where the run executed: the runner's time zone, locale, OS, Node.js version and CI image, each browser as
   * its page reports itself (with the capture fixtures), and each instrumented server under test. The dashboard
   * shows when they change between runs or shards. Defaults to `true`. Can also be forced off with
   * `PIWI_COLLECT_ENVIRONMENT_INFO=false`.
   */
  collectEnvironmentInfo?: boolean;
  /** Collect step timings, network requests and web vitals. Defaults to `true`. */
  collectPerformanceMetrics?: boolean;
  /**
   * Capture per-action locator snapshots that power failure-time healing
   * suggestions. Adds a small per-action cost (one DOM read, rarely two,
   * sometimes an ARIA snapshot) and one DOM read per new document in the test
   * worker. Defaults to `true`; automatically disabled
   * when `collectPerformanceMetrics` is `false` (the reporter discards the data
   * in that case anyway). Can also be forced off with `PIWI_CAPTURE_LOCATORS=false`.
   */
  captureLocators?: boolean;
  /**
   * Capture the page's state at test end (URL, history state, localStorage/
   * sessionStorage key names + value lengths, cookie names + flags). Values of
   * storage entries and cookies are never captured. Defaults to `true`;
   * automatically disabled when `collectPerformanceMetrics` is `false`. Can
   * also be forced off with `PIWI_CAPTURE_PAGE_STATE=false`.
   */
  capturePageState?: boolean;
  /**
   * Capture a lightweight inventory of each visited page on *passing* runs — the
   * interactive controls (role + accessible name) and links (name, with the query
   * and hash stripped from the href) present as the test navigates — so the
   * dashboard can tell which controls and links the suite exposes but never
   * exercises. Only names and hrefs are captured, never field values; a page's
   * controls are read at most once per worker per run. **Defaults to `false`** —
   * opt in with `capturePageInventory: true` (or `PIWI_CAPTURE_PAGE_INVENTORY=true`).
   * Automatically disabled when `collectPerformanceMetrics` is `false`.
   */
  capturePageInventory?: boolean;
  /**
   * Record which application source files each test executes: the files whose
   * functions ran, from Chromium's JavaScript coverage, resolved through the
   * dev server's module URLs or the bundle's source maps. It answers "which
   * tests reach this file?" for test selection, change coverage and
   * `piwi preflight`. Only repository-relative file paths are sent. Chromium only;
   * other browsers record nothing. It adds time to every test, so run it on
   * one scheduled job rather than every run. **Defaults to `false`** — opt in
   * with `captureCodeReach: true` (or `PIWI_CAPTURE_CODE_REACH=true`), the
   * same as `coverage.browser: 'files'`. Automatically disabled when
   * `collectPerformanceMetrics` is `false`.
   */
  captureCodeReach?: boolean;
  /**
   * The directories module paths and source-map sources are resolved against
   * for `captureCodeReach`, relative to the Playwright config, before the
   * repository root, which is always tried last. Defaults to the Playwright
   * config's directory. Set it to the dev server's root when that is not the
   * config's directory (Nuxt: `['app']`).
   *
   * An object gives directories per origin instead, for an application whose
   * tests reach several dev servers that serve modules at the same paths (one per
   * portal): a script resolves against the directories of its own origin, else
   * of the origin of the page that loaded it, then those under `'*'`
   * (`{ 'http://localhost:3001': 'portals/admin', '*': ['app'] }`).
   */
  codeReachRoots?: string[] | Record<string, string | string[]>;
  /**
   * Record, per test, which source code ran, in the browser and in the
   * backend, and send it with the test as its coverage. Rides the capture
   * fixtures. Off on both sides unless set, and automatically disabled when
   * `collectPerformanceMetrics` is `false`.
   */
  coverage?: {
    /**
     * What the browser side records: `'files'`, the application files whose
     * functions ran, from Chromium's JavaScript coverage, which is what
     * `captureCodeReach: true` records; `'functions'` adds the start and end
     * line of each function that ran, read through the dev server's modules or
     * the bundle's source maps; `'lines'` also adds the lines that ran and the
     * executable lines of each file, from V8's block coverage, which slows the
     * page's script down more than function coverage does; `'off'` records
     * nothing. Paths, and line numbers with `'functions'` and `'lines'`, are
     * sent, never source code or hit counts. Defaults to `'off'`. Can also be set
     * with `PIWI_COVERAGE_BROWSER`.
     */
    browser?: 'off' | 'files' | 'functions' | 'lines';
    /**
     * What the server side records, from a backend built with Piwi's coverage
     * instrumentation (ASP.NET Core: `-p:PiwiCoverage=true`; Nitro:
     * `PIWI_COVERAGE_BUILD=true`), which names each request's coverage on its
     * response: `'files'` sends the backend files each test ran, `'functions'`
     * adds the start and end line of each function that ran, `'lines'` adds the
     * executed lines. The reporter collects a
     * test's coverage from the backend after the test ends, never in the test,
     * and at the end of the run sends the run's coverage of the backend too.
     * Line numbers are sent with `'functions'` and `'lines'` only, never source
     * code or hit counts. Defaults to `'off'`. Can also be set with
     * `PIWI_COVERAGE_SERVER`.
     */
    server?: 'off' | 'files' | 'functions' | 'lines';
    /**
     * What the browser's style sheets record: `'rules'`, the rules that
     * matched an element during each test, from Chromium's CSS rule usage, each
     * as its first and last line in the application's style sheet (a `.css`
     * file served as written, a Vite dev server's styles, or a sheet with a
     * source map), sent where a script's functions are; `'off'` records
     * nothing. A change to a rule then selects the tests that rendered it. It
     * costs style recalculation time, a little on most pages and up to half
     * the test's time on a page with large style sheets and frequent
     * re-renders, so it is a choice of its own. Chromium only. Defaults to
     * `'off'`. Can also be set with `PIWI_COVERAGE_CSS`.
     */
    css?: 'off' | 'rules';
  };
  /**
   * Match each test to its history on the dashboard by an external ID, the ID the test has in your own test
   * management tool, so a test keeps its history when it is renamed or moved. A test declares its ID with a
   * `piwi:id` annotation (`{ type: 'piwi:id', description: '12526' }`), which wins, or the ID is read from its title
   * with `pattern`. Two tests declaring the same ID are reported before the first test runs, and matched by file,
   * describe path and title instead.
   */
  externalId?: {
    /**
     * Where the ID sits in a test's own title (not its describe path): `/^(\d+), /` reads `12526` from
     * `'12526, Log in with Email'`. The ID is the first capture group, or the whole match without a group. A string
     * is compiled with `new RegExp(value)`; one that does not compile turns external IDs off for the run, with an
     * error, but never fails it. Can also be set with `PIWI_EXTERNAL_ID_PATTERN`.
     */
    pattern?: RegExp | string;
    /**
     * Show the title without its ID on the dashboard, next to the ID. The whole match of `pattern` is removed from
     * the title shown; the title stored and matched on stays whole. Defaults to `false`.
     */
    stripFromTitle?: boolean;
    /**
     * What two tests declaring the same ID do: `'report'` lists them in the console and on the run page; `'fail'`
     * also fails the run once its tests have run. Either way the run matches them by file, describe path and title.
     * Defaults to `'report'`. Can also be set with `PIWI_EXTERNAL_ID_ON_DUPLICATE`.
     */
    onDuplicate?: 'report' | 'fail';
  };
  /**
   * Capture server-side spans for each API/document request the test makes,
   * read from the `X-Piwi-Trace` response header emitted by a Piwi
   * instrumentation plugin (e.g. `@piwitests/instrumentation-nitro`). The spans show
   * up next to the network request in the dashboard and feed AI diagnosis. Free
   * when no instrumentation is present (the header is simply absent). Defaults
   * to `true`; automatically disabled when `collectPerformanceMetrics` is
   * `false`. Can also be forced off with `PIWI_CAPTURE_SERVER_TRACES=false`.
   */
  captureServerTraces?: boolean;
  /**
   * Keep a ledger of the browsers, contexts, pages and API request contexts each
   * test opens, and list at the end of the run the ones left open after the
   * scope that created them ended (a context a test never closed, a `beforeAll`
   * context no `afterAll` closes, a browser a test launched itself), the pages
   * opened and never used, and the pages, listeners and route handlers piling up
   * on a page or context that lives across tests. Each finding names the line or
   * the fixture that opened the object. Rides the capture fixtures and costs a
   * few bookkeeping steps per test. Also samples the run's processes and the
   * machine, with or without the fixtures, and prints what the run cost: CPU by
   * process, time spent waiting for a CPU, peak memory and disk. The findings,
   * the run's cost and each test's go to the dashboard with the run, on its
   * Resources tab. Defaults to `true`. Set to `false` (or
   * `PIWI_CAPTURE_RESOURCES=false`) to turn both off.
   */
  captureResources?: boolean;
  /**
   * What the capture fixtures do when a test leaves open a browser, context,
   * page or API request context that the test itself opened (its body or its
   * `beforeEach`/`afterEach` hooks; a fixture's objects are the fixture's):
   * `'report'` lists it in the end-of-run summary, `'fail'` also fails the test
   * with the line that opened it, and `'close'` closes it when the test ends and
   * still lists it. A `beforeAll` object left open is only ever reported. Each
   * test is judged when it ends, so a test that hands what it opened to the next
   * one fails under `'fail'` and loses it under `'close'`: open such objects in
   * `beforeAll` and close them in `afterAll`. Defaults to `'report'`. Can also
   * be set with `PIWI_LEAK_CHECK`.
   */
  leakCheck?: 'report' | 'fail' | 'close';
  /**
   * Sample the ARIA snapshot at the end of a *passing* test, so a later failure
   * can be diffed against the page as it last looked when green. Rate-limited by
   * the server: at run start the reporter asks which tests are due a fresh
   * sample (their newest green snapshot is older than a day, or missing) and
   * captures only those, so steady-state runs pay nothing. Rides the existing
   * capture fixtures — no snapshot is taken without them. Defaults to `true`.
   * Set to `false` (or `PIWI_SAMPLE_ARIA_ON_PASS=false`) to never sample on pass.
   */
  sampleAriaOnPass?: boolean;
  /**
   * Upload the application's declared surface: at run start, a committed
   * `piwi.manifest.json` next to the Playwright config and the instrumentation
   * package's `/__piwi/manifest` of each `baseURL` whose first response carries an
   * instrumentation header; as the run's last test ends, the manifest of every
   * other origin whose responses carried one. A route or page the manifest declares that no
   * test reaches becomes a "declared, never hit" gap. Defaults to `true`; set to
   * `false` (or `PIWI_UPLOAD_MANIFEST=false`) to never upload.
   */
  uploadManifest?: boolean;
  /**
   * When installed via `wrapConfig`, default Playwright's own `screenshot` and
   * `trace` options on the top-level `use` block so a failing test keeps a
   * screenshot (`'only-on-failure'`) and a trace (`'retain-on-failure'`) even
   * without the capture fixtures — the trace alone unlocks the DOM snapshot,
   * full call stack, full network with bodies and the visual diff. The trace
   * records DOM snapshots, not ARIA snapshots. To record those too (Playwright
   * 1.63+), for the in-execution page diff and the accessibility tree at the
   * failing action, set the trace yourself: `use: { trace: { mode: 'retain-on-failure',
   * snapshots: { dom: true, aria: true } } }`. They cost run time on every
   * attempt, passing ones included: Playwright waits for up to three ARIA
   * snapshots per input action, each hundreds of milliseconds on a large page
   * (ten clicks on a 1,000-row table took 8,967 ms with them against 1,021 ms
   * without, on Playwright 1.64.1 and Chromium). Add `screen: true` for a PNG
   * per action, the trace's biggest storage cost. Only fills options the config
   * leaves unset; an explicit value (including `'off'`) and per-project `use`
   * blocks are never touched. Defaults to `true`. Set to `false` (or
   * `PIWI_DEFAULT_CAPTURE=false`) to opt out and let Playwright's own defaults
   * stand.
   */
  defaultCapture?: boolean;
  /**
   * When installed via `wrapConfig`, give `test` of `@playwright/test` the
   * capture fixtures in each worker of a run the desktop app, an editor or
   * `npx piwi runs` follows, so a spec that does not take them still shows
   * its pages live in the Runs window and the editors' views, whichever way
   * it imports `test` and whatever `test.extend` or `mergeTests` it makes of
   * it, a file the config imports included. A run nothing follows, a CI run
   * included, is never changed.
   * Defaults to `true`. Set to `false` (or `PIWI_LIVE_FIXTURES=false`) to
   * leave `test` as it is; `npx piwi runs` still gives the `test` a spec
   * imports by name the fixtures for its own runs.
   */
  liveFixtures?: boolean;

  // ── App under test ─────────────────────────────────────────────────────────
  /**
   * Check that each `baseURL` the run's projects use answers before any test
   * starts, and stop the run with a message naming the ones that do not, so a
   * suite never runs against an environment that is down. Any HTTP answer
   * counts (a redirect or a 404 included) except a 502, 503 or 504 from a
   * gateway; each base URL gets three tries of 10 seconds, 2 seconds apart,
   * sent with the project's `ignoreHTTPSErrors` and `proxy`. A stopped run
   * runs no test, and shows on the dashboard as a failed run with that
   * message. The reporter's global setup checks first, after `webServer` has
   * started, before the config's own `globalSetup` (leave it off when that
   * setup is what starts the app) and before it registers the run, the
   * top-level projects the run selects: the ones `--project` names, or every
   * project but those declared `default: false` (Playwright 1.64+); and,
   * where no other global setup runs (one may write a test file) and the
   * command line reads one way (no `--`, no short options run together), not
   * one the command line's file filters, read as Playwright reads them, match
   * no test file of. It cannot know yet which of them hold a test once the grep
   * filters, `--last-failed`, `--only-changed` or `--test-list` apply, so it
   * still checks a top-level project those leave with no test. On
   * Playwright 1.62 and later, a Piwi reporter entry with this option on then
   * checks in its `preprocess` the dependency and teardown projects of the
   * projects that hold a test, before `--shard` and `--last-failed` narrow
   * the run. Where no Piwi reporter does (an older Playwright, a run whose
   * reporters leave Piwi's out, as `--reporter` or Playwright's test MCP
   * server does), the global setup checks those dependency and teardown
   * projects too, whether or not a project that needs them holds a test.
   * With the reporter entry alone, without Piwi's global setup, only
   * `preprocess` checks, on Playwright 1.62 and later; so it does in a
   * later run of a test server that runs the global setup once (the VS Code
   * extension's default), after the run registers. The check runs from this
   * machine's network: for a project whose browser runs on another machine
   * (`connectOptions`) and whose `exposeNetwork` rule does not cover the base
   * URL's host and port, its message says so, since that browser reaches the
   * app from its own network. When a project the run selects has a
   * `webServer` of its own (Playwright 1.66+), every project is checked only
   * in `preprocess`, since Playwright starts that server after the global
   * setups and it may serve any project's base URL. **Defaults to `false`**. Can also be set with `PIWI_CHECK_BASE_URL=true`.
   */
  checkBaseUrl?: boolean;

  // ── Local debugging aids (headed runs only, never under CI) ────────────────
  /**
   * Open Piwi's own failure-time overlay on the failing page — for inspecting
   * the page and picking a locator for any element (click an element → confirm
   * a ranked replacement locator). This is Piwi's own in-page overlay, not
   * Playwright's native inspector, so a confirmed pick flows back into the
   * dashboard. `pickLocatorOnFailure` opens the same overlay targeted at the
   * broken locator; this opens it for the whole page. Local debugging aid: only
   * takes effect in a headed browser (`headless: false` / `--headed`), never
   * under CI, and only on a test's final attempt when retries are configured.
   * The run waits until the overlay is resolved. Defaults to `false`. Can also
   * be enabled with `PIWI_INSPECT_ON_FAIL=true`.
   */
  inspectOnFailure?: boolean;
  /**
   * Open Piwi's locator picker on the failing page when a locator action
   * fails: click the element the locator should have matched, confirm one of
   * the ranked replacement locators generated for it, and the choice is
   * recorded — folded into the run's locator snapshots (so the dashboard's
   * healing panel shows it) and attached as `piwi-user-pick` with a report
   * annotation. Same gate as `inspectOnFailure`: headed browser only, never
   * under CI, final attempt only. Defaults to `false`. Can also be enabled
   * with `PIWI_PICK_LOCATOR_ON_FAIL=true`.
   */
  pickLocatorOnFailure?: boolean;

  // ── Streaming ──────────────────────────────────────────────────────────────
  /**
   * Enable live streaming of results (falls back to batch if unsupported). An
   * interrupted stream is retried until it catches up. Live events the
   * dashboard refuses, or has not taken two and a half minutes after they first
   * failed, leave the live stream so the later ones flow; when test results are
   * among the events the dashboard never took, the run is sent again as a batch
   * at its end. Defaults to `true`.
   */
  streaming?: boolean;
  /**
   * Number of queued events that triggers a send during streaming: test starts
   * and results, and live steps while someone has the run open on the
   * dashboard. Defaults to `20`.
   */
  streamingBatchSize?: number;
  /** Max delay (ms) before flushing pending events during streaming. Defaults to `2000`. */
  streamingBatchDelay?: number;
  /**
   * Byte budget for the in-memory stream buffer (the queue of events waiting to
   * reach the dashboard, and the crash-recovery file it writes if delivery
   * fails). When the server is unreachable or a huge suite outruns delivery, the
   * queue is capped here instead of growing without bound: the lowest-value
   * events are shed first — live step progress, then per-test `begin` markers,
   * and only as a last resort test results (the final counts and the end-of-run
   * batch submit stay complete regardless). Defaults to `104857600` (100 MB).
   * Set to `0` to disable the cap (unbounded). Can also be set with
   * `PIWI_MAX_STREAM_BUFFER_BYTES`.
   */
  maxStreamBufferBytes?: number;

  // ── CI gate ────────────────────────────────────────────────────────────────
  /**
   * Fail the run when any test was flaky (one attempt failed and another passed). Forwarded
   * to Playwright's native `failOnFlakyTests` config option (Playwright 1.52+)
   * when the reporter is installed via `wrapConfig`, so a flaky-only run exits
   * non-zero without any server round-trip. Defaults to `false`. Can also be
   * set with `PIWI_FAIL_ON_FLAKY_TESTS`.
   */
  failOnFlakyTests?: boolean;

  // ── Sharding ───────────────────────────────────────────────────────────────
  /**
   * Split a sharded run (`--shard=i/n`) between its shards by recorded durations rather than by test count, keeping
   * every test that shares a lock, and every group Playwright runs in one worker (a serial describe, a file that is not
   * fully parallel), in one shard. Each shard lists the suite before Playwright shards it, then gets the split from the
   * timings file `shardTimings` names, else from the dashboard, which stores its answer so that every shard of the run
   * reads the same one. Needs Playwright 1.62 or later; stands aside for `--last-failed`, `--only-changed`,
   * `--test-list` and `--test-list-invert`, whose selection differs per machine. When the shard cannot get the split
   * (the dashboard does not answer within 10 seconds or answers wrongly, the timings file or `@piwitests/shards` cannot
   * be read), Playwright splits the run as usual; with `'strict'`, the shard fails instead, before any test runs, as it
   * does when its pass reuse plan cannot be read. With neither a timings file nor a dashboard to ask (the reporter off,
   * or a run a team instance requested), with no timings file yet, or below Playwright 1.62, Playwright splits the run,
   * `'strict'` or not. Each shard reports how it was split, and the dashboard adds a run error when the shards of a run
   * split it differently. Defaults to `false`. Can also be set with `PIWI_BALANCE_SHARDS` (`true`, `false` or
   * `strict`).
   */
  balanceShards?: boolean | 'strict';
  /**
   * The timings file a run sharded with `balanceShards` splits from, relative to the folder of the Playwright config:
   * each shard lists the suite, weighs each test by the file's durations and computes the same split with
   * `@piwitests/shards`, which the project installs (the reporter loads it from there, never bundles it). The
   * dashboard is then never asked for the split, though the run is still sent to it. A file that does not exist yet
   * leaves the split to Playwright with a warning, `'strict'` or not. Every shard of a run with this set writes its
   * record, `piwi-shards/shard-<i>-of-<n>.json` beside the config, from which the next timings file is built. Defaults
   * to `null`. Can also be set with `PIWI_SHARD_TIMINGS`.
   */
  shardTimings?: string | null;

  // ── Authentication ─────────────────────────────────────────────────────────
  /** Username or email address for dashboard login (use `apiKey` instead when possible) */
  username?: string | null;
  /** Password for dashboard login (used with `username`) */
  password?: string | null;
  /** API key for authentication (preferred over `username`/`password` for CI) */
  apiKey?: string | null;

  // ── Run metadata ───────────────────────────────────────────────────────────
  /** Additional report types to upload. Each entry can specify `type`, optional `dir`, and optional `label`. */
  reports?: Array<{ type: string; dir?: string; label?: string }>;
  /**
   * Stable label that ties shards together (e.g. CI run ID). Auto-detected from
   * CI env, with the CI job's id added for a run that is not sharded; a label
   * set here is used as it is. Override it when your CI is not detected, or to
   * keep matrix legs that report to one project apart.
   */
  runLabel?: string;
  /** Deployment environment for this run, e.g. `"production"`, `"staging"`, `"integration"` */
  environment?: string;
  /** Optional display label for the test run (e.g. "v2.3.1 release") */
  label?: string;
  /**
   * The suite this run reports, such as `smoke` or `full`, so the suites of one commit keep apart on its pull
   * request: each gets its own commit status, check run and comment (`piwi/tests / smoke`, `Piwi / smoke`). Unset
   * by default: the run reports under the names without a suite. Can also be set with `PIWI_SUITE`.
   */
  suite?: string;
  /**
   * Keep this run forever: the dashboard's retention never deletes it. Set it
   * for the runs worth keeping, such as release or tag builds. Defaults to
   * `false`. Can also be set with `PIWI_KEEP=true`.
   */
  keep?: boolean;
  /** Related issue reference, e.g. `"JIRA-123"` */
  relatedIssue?: string;
  /** CI job information */
  ciInfo?: string;
  /** Tags to categorize the test run */
  tags?: string[];
  /** Additional custom metadata as key-value pairs */
  customData?: Record<string, unknown>;

  // ── AI steps ───────────────────────────────────────────────────────────────
  /**
   * Natural-language locators and flows (`page.piwiLocator(...)` /
   * `page.piwiRun(...)`). An agent resolves each prompt once into a committed,
   * deterministic artifact; every run replays that artifact with plain
   * Playwright calls — zero LLM calls in the default `replay` mode.
   */
  ai?: {
    /**
     * `replay` (default) executes committed artifacts read-only and fails closed
     * on a miss; `resolve` authors missing entries; `heal` repairs entries that
     * no longer replay. Can also be set with `PIWI_AI`.
     */
    mode?: 'replay' | 'resolve' | 'heal';
    /**
     * Directory name (per spec) that holds the committed entries. Defaults to
     * `__piwi__`. Can also be set with `PIWI_AI_DIR`.
     */
    dir?: string;
    /**
     * On a replay miss: `fail` (default) errors with repro instructions, or
     * `fixme` marks the test fixme (yellow) instead. Can also be set with
     * `PIWI_AI_ON_MISS`.
     */
    onMiss?: 'fail' | 'fixme';
    /**
     * Max steps the agent may take resolving one `piwiRun` flow (the authoring
     * budget). Defaults to `20`. Can also be set with `PIWI_AI_MAX_FLOW_STEPS`.
     */
    maxSteps?: number;
    /**
     * Max characters of the page ARIA snapshot sent to the authoring model per
     * iteration (cost control). Defaults to `24000`. Can also be set with
     * `PIWI_AI_MAX_SNAPSHOT_CHARS`.
     */
    maxSnapshotChars?: number;
    /**
     * Timeout (ms) for the existence probe of an `optional` step during replay.
     * Defaults to `2000`. Can also be set with `PIWI_AI_OPTIONAL_PROBE_TIMEOUT`.
     */
    optionalProbeTimeout?: number;
    /**
     * Timeout (ms) for a step's `waitForResponse` (the Ajax wait) during replay,
     * and the network-settle window during authoring. Omitted uses Playwright's
     * default action timeout. Can also be set with `PIWI_AI_RESPONSE_WAIT_TIMEOUT`.
     */
    responseWaitTimeout?: number;
    /**
     * Send a screenshot to the authoring model as a vision fallback when the page's
     * ARIA snapshot is empty (a canvas-heavy page the model otherwise can't ground
     * against). **Requires a vision-capable model** — leave it off (the default) for
     * models that don't accept images. Only affects `resolve`/`heal`, never replay.
     * Can also be set with `PIWI_AI_SCREENSHOT_FALLBACK`.
     */
    screenshotFallback?: boolean;
  };

  // ── Output & diagnostics ───────────────────────────────────────────────────
  /**
   * Write a JSON file with the submitted run's dashboard URL, id, project id,
   * status, test counts and length after the run lands, so a CI pipeline can consume it (e.g. feed the
   * run URL into a custom email step). Any CI can read the file. GitHub Actions
   * step outputs / job summary and GitLab dotenv reports are emitted
   * automatically when running under those systems, regardless of this option.
   * The file an earlier run left there is removed as the run begins, so a run that
   * reaches no dashboard leaves none. Can also be set with `PIWI_OUTPUT_FILE`.
   */
  outputFile?: string;
  /** Enable verbose logging for debugging. Defaults to `false`. */
  verbose?: boolean;
}

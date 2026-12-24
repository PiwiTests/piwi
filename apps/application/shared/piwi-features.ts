/**
 * The product feature catalog — one entry per user-facing feature. The groups
 * follow the five jobs Piwi serves, in the order of What Piwi does
 * (`apps/docs/guide/what-piwi-does.md`): keep the history, explain the
 * failures, hand back a fix and find what the tests miss, each followed by the
 * narrower groups that hang off it; then write and debug tests, which is the
 * Tools section (`section: 'tools'`, `TOOLS_SECTION`): its loop first, then
 * the tools a reader installs. Trends and reports and the operator surface
 * come last.
 *
 * It is the one grouping of the product. The docs render four things from it:
 * the All features page (`apps/docs/reference/features.md`, built at
 * `docs:gen`), the Features and Tools sidebars (`apps/docs/.vitepress/navigation.ts`)
 * and the landing page's cards. An entry's `title` is also its page's H1 and
 * sidebar label, so a feature has one name everywhere.
 *
 * Kept dependency-free in `shared/` so the docs generator can import it with no
 * app/runtime deps, exactly like `piwi-env-vars.ts`. `docs-drift.test.ts`
 * resolves every `doc` target here against a real page + heading, so a renamed
 * page or moved anchor fails the test.
 */

/**
 * What a feature needs beyond a running reporter. The reporter is the baseline
 * every feature builds on, so an empty list renders as "reporter" — anything
 * listed is the extra a reader must switch on.
 */
export type FeatureNeed =
  | 'fixtures' // the capture fixtures
  | 'llm' // a configured AI provider key
  | 'scm' // a source-control access token
  | 'backend' // a backend instrumentation package in the app under test
  | 'desktop' // the desktop app
  | 'extension' // the browser extension
  | 'editor' // the VS Code extension or the JetBrains plugin
  | 'admin'; // an administrator (or auth disabled)

/** Human labels for the need chips, used by the All features generator. */
export const FEATURE_NEED_LABELS: Record<FeatureNeed, string> = {
  fixtures: 'capture fixtures',
  llm: 'an AI key',
  scm: 'an SCM credential',
  backend: 'a backend integration',
  desktop: 'the desktop app',
  extension: 'the browser extension',
  editor: 'the editor extension',
  admin: 'an administrator',
};

/**
 * The docs page that switches each prerequisite on. The `<Needs>` chips on the
 * docs pages link here, and `docs-drift.test.ts` resolves every target.
 */
export const FEATURE_NEED_DOCS: Record<FeatureNeed, string> = {
  fixtures: 'guide/capture-fixtures',
  llm: 'guide/ai-provider',
  scm: 'guide/source-control',
  backend: 'guide/backend-logs',
  desktop: 'features/desktop',
  extension: 'features/extension',
  editor: 'features/editors',
  admin: 'operate/authentication#roles',
};

export interface PiwiFeature {
  /** The feature, in the words a reader would type; also its page's H1 and sidebar label. */
  title: string;
  /** One line: what it does. */
  summary: string;
  /** Extra prerequisites beyond the reporter; empty means reporter only. */
  needs: FeatureNeed[];
  /** Where it lives in the dashboard — a short route/tab hint. */
  where: string;
  /** Docs page (+ optional `#anchor`), resolved by `docs-drift.test.ts`. */
  doc: string;
  /** In a tool group, the labeled part of the sidebar it sits under ("Set up"); entries that share one are consecutive. */
  part?: string;
  /** In a Features group, the title of the entry of the same group it is nested under in the sidebar; it follows that entry. */
  parent?: string;
}

export interface FeatureGroup {
  /** The job, the delivery route or the tool this group of features serves. */
  title: string;
  /**
   * `'tools'` for a tool the reader installs: the group goes in the Tools
   * sidebar, and its first entry, when it carries the group's title, is the
   * tool's own page. `'self-hosting'` for the operator's features, whose pages
   * are in the Self-hosting sidebar. Absent for a group of the Features sidebar.
   */
  section?: 'tools' | 'self-hosting';
  /** `false` for a group with no card of its own on the landing page. */
  card?: false;
  /** One line describing it, shown under its heading on the All features page and on its landing card. */
  intro: string;
  features: PiwiFeature[];
}

/**
 * The Tools section of the docs, where the fifth job lives: its name in the
 * navigation, the job it serves (the title of its landing card, beside the
 * other jobs' cards) and the line of that card.
 */
export const TOOLS_SECTION = {
  title: 'Tools',
  job: 'Write and debug tests',
  intro:
    'Record a test from the editor or the browser, run it, stop it at a breakpoint and write the fix where it stopped, with the editor extensions, Piwi Picker, the desktop app, coding agents and the piwi command line.',
};

export const PIWI_FEATURE_GROUPS: FeatureGroup[] = [
  {
    title: 'Keep the history',
    intro:
      'CI deletes every report it makes. Piwi keeps every run, trace and report, so "has this always been flaky?" and "did my fix hold?" are answerable at all.',
    features: [
      {
        title: 'UI overview',
        summary: 'Every run, trace and HTML report kept and browsable, live-updating as runs start and finish.',
        needs: [],
        where: 'Home; Project → Runs',
        doc: 'features/ui-overview',
      },
      {
        title: 'Guides',
        summary:
          'Step-by-step walkthroughs of common tasks on your own dashboard, from a first run to the Flake Lab, with no AI model.',
        needs: [],
        where: 'Command palette → Guides; the assistant panel',
        doc: 'features/guides',
      },
      {
        title: 'Branches',
        summary: 'Branch as a first-class dimension: filter by it, and compare against a baseline computed per branch.',
        needs: [],
        where: 'Project → Filters',
        doc: 'features/branches',
      },
      {
        title: 'What changed in a run',
        summary: 'Compare two runs — newly failing, newly passing, still red — against a chosen baseline.',
        needs: [],
        where: 'Test run → Changes',
        doc: 'features/run-changes',
      },
      {
        title: 'Import past runs',
        summary:
          'Backfill history from existing Playwright blob reports or trace files so trends start with a past, not empty.',
        needs: ['admin'],
        where: 'project page → Import; ingest API',
        doc: 'guide/importing-runs',
      },
      {
        title: 'Offline export',
        summary:
          'A run or execution exported as a self-contained bundle (and a Perfetto trace) that outlives retention.',
        needs: [],
        where: 'Run / execution → Export',
        doc: 'features/offline-export',
      },
      {
        title: 'Share links',
        summary:
          'A signed, read-only link to a failure, a quality report or a live dashboard for someone without an account, and a status badge for a README.',
        needs: [],
        where: 'Execution → Share',
        doc: 'features/share-links',
      },
    ],
  },
  {
    title: 'Explain the failures',
    intro:
      'Group forty red tests into the three problems behind them, score the flaky ones by the CI minutes they waste, and — optionally — have an LLM explain a cluster against your real git diff.',
    features: [
      {
        title: 'Failure evidence',
        summary:
          'One failing execution, diagnosis-first: error, clues, attempts, trace-powered views and (with fixtures) console, network and ARIA.',
        needs: [],
        where: 'Test case → execution',
        doc: 'features/evidence',
      },
      {
        title: 'Trace view',
        summary:
          "Every action of an execution's trace, the page before and after each one and what each call did, on the Timeline's axis.",
        needs: [],
        where: 'Execution → Open trace',
        doc: 'features/trace-view',
        parent: 'Failure evidence',
      },
      {
        title: 'Locators in a trace',
        summary:
          "What a locator matches on any action's page of a trace, outlined and counted with Playwright's matching rules, and a match's accessibility snapshot.",
        needs: [],
        where: 'Trace view → Locator',
        doc: 'features/trace-locators',
        parent: 'Failure evidence',
      },
      {
        title: 'Local traces',
        summary:
          'A trace.zip from your machine in the trace view with nothing uploaded, and the trace of a desktop run’s test as it grows.',
        needs: [],
        where: 'Command palette → Open a trace file; Local runs → Inspect',
        doc: 'features/local-traces',
        parent: 'Failure evidence',
      },
      {
        title: 'Run video',
        summary:
          'Play the videos of a finished run one test after another, grouped by worker or file, with a checklist.',
        needs: [],
        where: 'Test run → Video',
        doc: 'features/run-video',
      },
      {
        title: 'Failure clusters',
        summary:
          'Failures sharing an error fingerprint collapsed into one cluster, with an owner, a known-issue link and a verdict on whether its fix worked.',
        needs: [],
        where: 'Test run → Tests → Group by: Cluster; Project → Failures → Clusters',
        doc: 'features/failure-clusters',
      },
      {
        title: 'Failure inbox',
        summary:
          'The open clusters you still owe a decision, in queues such as New, Mine or Regressions, triaged from the row, the keyboard or a bulk bar.',
        needs: [],
        where: 'Home → Failure inbox',
        doc: 'features/failure-inbox',
      },
      {
        title: 'Environment incidents',
        summary:
          'A run that failed because the app under test was down, recognized and kept out of flaky scores, baselines, fix verification and the gate.',
        needs: [],
        where: 'Test run header; Home inbox; Project → Runs chart → Markers',
        doc: 'features/environment-incidents',
      },
      {
        title: 'Run environment',
        summary:
          'Where each run executed (runner, browsers, servers under test) and what changed between runs, shards, or a failure and its last pass.',
        needs: [],
        where: 'Test run header → Environment; Test run → Changes; Test → State',
        doc: 'features/run-environment',
      },
      {
        title: 'Flaky tests & quarantine',
        summary:
          'Flaky detection and cost scoring, the suspects each flaky test’s history points at, and quarantine that keeps a known-bad test running but off the merge gate.',
        needs: [],
        where: 'Project → Failures → Flaky',
        doc: 'features/flaky-tests',
      },
      {
        title: 'Flake Lab',
        summary:
          'Make a flaky test fail on demand: `piwi flake` replays each suspect as a condition next to a control, and `piwi flake verify` proves the fix under the same condition.',
        needs: ['fixtures'],
        where: 'Project → Flake Lab; Test case → Flakiness; reporter (`piwi flake`)',
        doc: 'features/flake-lab',
      },
      {
        title: 'AI diagnosis',
        summary:
          'An LLM explains a cluster against your actual diff, with a suggested patch validated against your source first.',
        needs: ['llm'],
        where: 'Cluster → Diagnosis',
        doc: 'features/ai-diagnosis',
      },
      {
        title: 'Assistant',
        summary:
          'Questions about your runs, failures and setup answered by your AI model from the read tools agents use, with your access; a change it proposes runs only when you click Apply.',
        needs: ['llm'],
        where: 'Sidebar → Ask Piwi; Ctrl+I; command palette',
        doc: 'features/assistant',
      },
      {
        title: 'Backend logs',
        summary:
          'Server-side warnings, errors and spans captured per test and shown next to the request that triggered them.',
        needs: ['backend'],
        where: 'Execution → Network',
        doc: 'guide/backend-logs',
      },
    ],
  },
  {
    title: 'Watch a run',
    card: false,
    intro:
      'Follow a run while it goes: how far it is, in the same words in every tool, the page each worker is on, and the test that has run far longer than its passing runs took.',
    features: [
      {
        title: 'Follow a run',
        summary:
          'Follow a run while it goes, in the same words everywhere: its number and page (#78 · Open) and where a test stopped and why on the run page, in both editors, the Runs window, the desktop app and the terminal, and how far it is in the editors and the Runs window.',
        needs: [],
        where: 'Test run page, editor status bars, Runs window, desktop app, terminal',
        doc: 'features/watch-a-run',
      },
      {
        title: 'Live view of a run',
        summary:
          'Watch the page each worker of a running CI run, or of a run a developer shares (Share live), is on, beside its step: a few images a second, only while someone watches, to who may open the run, never stored.',
        needs: ['fixtures'],
        where: 'Test run → Tests → Watch; Project → Settings → Live view',
        doc: 'features/live-view',
      },
      {
        title: 'Live view availability',
        summary:
          'What a running CI or shared run’s Tests tab says of its live view, and what to do: the view off, a run without a key, no worker connected yet, a run not shared live, or a Watch that hears nothing behind a reverse proxy that buffers the streams.',
        needs: ['fixtures'],
        where: 'Test run → Tests',
        doc: 'features/live-view-availability',
        parent: 'Live view of a run',
      },
      {
        title: 'Watch all workers',
        summary:
          'Every worker of a running CI or shared run as a tile on its run page, an image a second each; a click shows one in full, and Follow what needs attention moves to the worker whose test failed, got stuck or stopped, saying why.',
        needs: ['fixtures'],
        where: 'Test run → Tests → Watch all',
        doc: 'features/watch-all',
        parent: 'Live view of a run',
      },
      {
        title: 'Page events, text and filmstrip',
        summary:
          'Under a worker’s live view: its page’s console errors, failed and slow requests with what the backend logged of them, its text as roles and names to search, and a filmstrip of its calls, masked in the worker and never stored.',
        needs: ['fixtures'],
        where: 'Test run → Tests → Watch → Page events, Page text',
        doc: 'features/live-view-layers',
        parent: 'Live view of a run',
      },
      {
        title: "Inspect a worker's page",
        summary:
          'In a worker’s live view, the page at each call of its running test as a document, before it, at its action and after it, rendered without its scripts, with the locator picker on it: sent only while open, its secret fields removed in the worker, never stored.',
        needs: ['fixtures'],
        where: 'Test run → Tests → Watch → Inspect',
        doc: 'features/live-inspect',
        parent: 'Live view of a run',
      },
      {
        title: 'Hold a failing CI test',
        summary:
          'A CI test that fails while someone who may control the project’s runs watches its worker waits at its failure, its page open for Inspect, until Let it go or the project’s longest hold: off by default, its result unchanged.',
        needs: ['fixtures'],
        where: 'Project → Settings → Live view; Test run → Tests → Watch → Let it go',
        doc: 'features/hold-ci-failure',
        parent: 'Live view of a run',
      },
      {
        title: 'Pause a CI test',
        summary:
          'Someone who may control the project’s runs pauses a CI test they watch before its next call, then resumes it or ends it, as a local run’s Pause does: off by default, beside Hold a failing CI test.',
        needs: ['fixtures'],
        where: 'Project → Settings → Live view; Test run → Tests → Watch → Pause',
        doc: 'features/pause-ci-test',
        parent: 'Live view of a run',
      },
      {
        title: 'Share a local run live',
        summary:
          'Let a teammate watch a run on your machine from its page on the team instance: Share live from VS Code, a JetBrains IDE, the Runs window or the desktop app, and stop it the same way.',
        needs: ['fixtures'],
        where: 'VS Code, JetBrains IDEs, Runs window, desktop app → Share live',
        doc: 'features/share-live',
      },
      {
        title: 'Stuck tests',
        summary:
          'A running test that has run far longer than its passing runs took is marked Stuck? on its run page, and a test.stuck notification goes out once per attempt, whoever watches.',
        needs: [],
        where: 'Test run → Tests; Notifications → test.stuck',
        doc: 'features/stuck-tests',
      },
    ],
  },
  {
    title: 'Time and resources',
    card: false,
    intro:
      'Where the time of the suite goes and what a run costs the machine: slow tests and fixed waits, browsers and pages left open, CPU, memory and disk.',
    features: [
      {
        title: 'Slow tests & wasted time',
        summary:
          'Slowest tests, timeout headroom, stale `test.slow()`, slow endpoints and Web Vitals — the time your suite costs.',
        needs: ['fixtures'],
        where: 'Project → Performance; Analytics',
        doc: 'features/slow-tests',
      },
      {
        title: 'Setup & teardown time',
        summary:
          'How long the global setup took, which the run’s duration leaves out, and the global teardown, with the steps you name in them.',
        needs: [],
        where: 'Run → Timeline; Project → Performance; MCP',
        doc: 'features/setup-teardown-time',
      },
      {
        title: 'Resource leaks',
        summary:
          'Browsers, contexts and pages your tests leave open or open for nothing, listed with the line that opened them.',
        needs: ['fixtures'],
        where: 'Run → Resources; Execution → Performance; reporter output',
        doc: 'features/resource-leaks',
      },
      {
        title: 'Leak history in CI',
        summary:
          'Each resource leak followed across runs: new to a branch or fixed after five clean runs, gated by `piwi gate` and listed in the pull-request comment.',
        needs: ['fixtures'],
        where: 'Run → Resources; `piwi gate`; pull-request comment; MCP',
        doc: 'features/leak-history',
        parent: 'Resource leaks',
      },
      {
        title: 'CPU, memory & disk',
        summary:
          'What a run cost the machine: CPU by process, time spent waiting for a CPU, peak memory and disk, after every run.',
        needs: [],
        where: 'Run → Resources; reporter output; GitHub job summary',
        doc: 'features/cpu-memory-disk',
      },
    ],
  },
  {
    title: 'Hand back a fix',
    intro:
      'The point is to leave with something to do, not just something to read: a ranked replacement locator, a validated patch, an owner, and the command that verifies the work.',
    features: [
      {
        title: 'Locator healing',
        summary:
          'When a selector breaks, ranked replacement locators captured from the last passing run, with a recommended fix.',
        needs: ['fixtures'],
        where: 'Execution → Locator fix',
        doc: 'features/locator-healing',
      },
      {
        title: 'Who uses a locator',
        summary:
          'Before changing an element, the tests whose steps reach it and the lines they reach it from, or check pasted locators against every run.',
        needs: [],
        where: 'Execution → Locators; Project → More actions → Locators',
        doc: 'features/locator-usage',
      },
      {
        title: 'Locator preflight',
        summary:
          'Before a push, the test locators your diff breaks — a renamed label, a removed test id, a changed translation — with the rewrite applied in place.',
        needs: [],
        where: 'piwi preflight',
        doc: 'features/preflight',
      },
      {
        title: 'Fix plans, reproduce & bisect',
        summary: 'A plan to reproduce a failure locally and bisect to the commit that introduced it.',
        needs: [],
        where: 'Cluster / execution → Fix plan',
        doc: 'features/fix-plans',
      },
      {
        title: 'Auto-heal PRs',
        summary:
          'A pull request that swaps a broken locator for its healed replacement — you review and merge, Piwi never does.',
        needs: ['fixtures', 'scm', 'admin'],
        where: 'Settings → Auto-heal',
        doc: 'features/auto-heal',
      },
      {
        title: 'Pull-request feedback',
        summary:
          'A summary of the failures on the branch posted to the PR, and a commit status for the run and the gate.',
        needs: ['scm'],
        where: 'Settings → Pull requests',
        doc: 'features/pr-feedback',
      },
      {
        title: 'Re-run in CI',
        summary:
          'A cluster’s, a run’s or a test’s tests, or the whole suite, run in CI from the page’s run button: a GitHub, GitLab or Bitbucket pipeline, or a Jenkins job or any CI server one request reaches.',
        needs: [],
        where: 'The run button of a project, run, execution, test or cluster',
        doc: 'features/ci-rerun',
      },
      {
        title: 'CI actions',
        summary:
          'The named workflows, pipelines and jobs a project starts CI through, with their inputs, credential and a Check that reads the target without starting it.',
        needs: [],
        where: 'Project → Settings → CI',
        doc: 'features/ci-actions',
        parent: 'Re-run in CI',
      },
      {
        title: 'CI merge gate',
        summary:
          'A `piwi gate` step that fails a CI job on the dashboard’s analysis of a run: new regressions, required tags or selections, flakiness, new clusters, leaks or quarantine debt, inconclusive on an environment incident, with an optional commit status of its own.',
        needs: [],
        where: 'CI (`piwi gate`); Project → Settings → Source control (Gate status)',
        doc: 'features/merge-gate',
      },
    ],
  },
  {
    title: 'Issue trackers',
    card: false,
    intro:
      'A failure filed where your team tracks its work: a Jira issue from a cluster, a run or a test, kept current as the failure evolves, and the results of a run sent to Zephyr Scale.',
    features: [
      {
        title: 'Issue tracking (Jira)',
        summary:
          'A Jira issue filed from a failure with the fix plan as its body, linked back as the known issue and kept in sync with the cluster.',
        needs: ['admin'],
        where: 'Cluster, execution or inbox row → Create issue',
        doc: 'features/issue-tracking',
      },
      {
        title: 'Issues about a run or a test',
        summary:
          'A Jira issue about a whole run, or about one test with no failure cluster, with your comment first and each submission filed once.',
        needs: ['admin'],
        where: 'Run header, or an execution’s More actions → Create issue',
        doc: 'features/run-issues',
      },
      {
        title: 'Issue automation',
        summary:
          'Rules that file an issue for a failure that keeps failing on the branches and environments you choose, and keep its comments and description current.',
        needs: ['admin'],
        where: 'Project → Settings → Issue tracker',
        doc: 'features/issue-automation',
      },
      {
        title: 'Results in Zephyr Scale',
        summary:
          'A finished CI run of the whole suite written to Zephyr Scale Cloud as one test run, one result per test case key, with a dry run first and a link back to the run.',
        needs: ['admin'],
        where: 'Project → Settings → Test management; run page',
        doc: 'features/test-management',
      },
    ],
  },
  {
    title: 'Run the right tests',
    card: false,
    intro:
      'Run the tests a change needs instead of the whole suite: saved selections, the tests a diff affects, and the tests whose code has not changed since they passed.',
    features: [
      {
        title: 'Test selections',
        summary:
          'Run only the tests that matter — changed files, a subset, balanced shards — from the CLI or the dashboard.',
        needs: [],
        where: 'Project → More actions → Selections; CLI',
        doc: 'features/test-selection',
      },
      {
        title: 'Impact from a diff',
        summary:
          'The tests a change affects, from what each test was seen to run: down to the tests that ran the changed lines when tests record coverage.',
        needs: [],
        where: 'CLI (`piwi run impact`); MCP get_impacted_tests',
        doc: 'features/change-impact',
      },
      {
        title: 'Run variables',
        summary:
          'Environment variables a project sets on every run Piwi starts for it and at the start of every command it gives to copy: the tenant one app serves several projects from.',
        needs: [],
        where: 'Project → Settings → Run variables',
        doc: 'features/run-variables',
      },
      {
        title: 'Environments',
        summary:
          'The deployments a project’s tests run against (Local, Staging, Production), kept as records: each run’s label resolves to one, and a run Piwi starts for one gets its run variables.',
        needs: [],
        where: 'Project → Settings → Environments',
        doc: 'features/environments',
      },
      {
        title: 'Deployed environments',
        summary:
          'For a run against a deployed environment, the application’s commit it ran against, from its server or its deploy markers: the Changes tab, suspect lines and the AI diagnosis read its changes, and a failure cluster names its first failing deploy.',
        needs: [],
        where: 'Test run header → Application; Test run → Changes; failure pages; Project → Settings → Environments',
        doc: 'features/deployed-environments',
        parent: 'Environments',
      },
      {
        title: 'Reuse forecast',
        summary:
          'How much recent test time re-ran code that had already passed unchanged, from recorded coverage, and the tests that failed with their code unchanged.',
        needs: ['fixtures'],
        where: 'Project → More actions → Selections; MCP get_reuse_forecast',
        doc: 'features/reuse-forecast',
      },
    ],
  },
  {
    title: 'Find what your tests miss',
    intro:
      'The runs you already have show which routes, pages and controls no test reaches, and which ones a test reaches without noticing when they break; each gap comes with a skeleton to start the missing test from.',
    features: [
      {
        title: 'Scenario gaps & the Test Map',
        summary:
          'Routes and pages your runs reach but no test checks, ranked by exposure, each with a skeleton to start from.',
        needs: ['fixtures'],
        where: 'Project → Coverage → Gaps',
        doc: 'features/scenario-gaps',
      },
      {
        title: 'Uncovered changes in pull requests',
        summary:
          'The files a pull request changed that no test observably reaches, posted back to the PR with a commit status.',
        needs: ['scm'],
        where: 'Pull request comment',
        doc: 'features/uncovered-changes',
      },
      {
        title: 'Code reach',
        summary:
          'Which tests execute each application source file, from JavaScript coverage on a scheduled run, by file or by function: feeds impact-from-diff, uncovered changes and preflight.',
        needs: ['fixtures'],
        where: 'Reporter options captureCodeReach and coverage.browser; Execution → Source; a file’s coverage page',
        doc: 'features/code-reach',
      },
      {
        title: 'CSS coverage',
        summary:
          'The style sheet rules each test’s pages matched, from Chromium’s CSS rule usage: a change to a rule selects the tests that rendered it.',
        needs: ['fixtures'],
        where: 'Reporter option coverage.css; Execution → Source; a file’s coverage page',
        doc: 'features/css-coverage',
      },
      {
        title: 'Server coverage',
        summary:
          'The backend files, functions and lines each test ran, per test, from an ASP.NET Core or Nitro build instrumented for coverage.',
        needs: ['fixtures', 'backend'],
        where: 'Reporter option coverage.server; Execution → Source; a file’s coverage page',
        doc: 'features/server-coverage',
      },
      {
        title: 'Combined coverage',
        summary:
          'The coverage reports of your unit tests (Vitest, coverlet, Microsoft code coverage), uploaded per commit and suite, next to the coverage the Playwright suite records.',
        needs: [],
        where: 'CLI (`piwi coverage upload`); Project → Coverage → Code; API and MCP tools',
        doc: 'features/combined-coverage',
      },
      {
        title: 'Coverage insights',
        summary:
          'From the coverage tests record: the code a failure ran that its last pass did not, a path that depends on which tests ran first, the code only some tests run before you quarantine them, and whether a new test reaches its target lines.',
        needs: ['fixtures'],
        where: 'Execution → Source; Test case → Path variation; API and MCP tools; the AI diagnosis',
        doc: 'features/coverage-insights',
      },
      {
        title: 'Probes',
        summary:
          'Whether a passing test would notice a fault behind a request: client probes run through the capture fixtures; server probes inject the fault inside the server, needing a backend package.',
        needs: ['fixtures'],
        where: 'Project → Coverage → Gaps; reporter (`piwi probe`)',
        doc: 'features/probes',
      },
    ],
  },
  {
    title: 'Write, run and fix a test',
    section: 'tools',
    intro:
      'Record a test from the editor or the browser, run it, stop it at a breakpoint and write the fix where it stopped: the loop from a new spec to a passing one.',
    features: [
      {
        title: 'Write, run and fix a test',
        summary:
          'The loop from a new spec to a passing test: which tool records it, runs it, stops it and writes the fix at the stop.',
        needs: ['fixtures'],
        where: 'Your editor; Piwi Picker; the desktop app',
        doc: 'features/write-run-fix',
      },
      {
        title: 'Watch a local test',
        summary:
          "The page of a test running on your machine, up to ten images a second, through its next tests and stops: from VS Code, a JetBrains IDE, Piwi Picker's Runs window or the desktop app, with Pause and watch to stop it there.",
        needs: ['fixtures'],
        where:
          "Piwi: Watch a worker's test; Tools → Piwi → Run control → Watch a worker's test in a JetBrains IDE; Watch on a worker of the Runs window or the desktop app",
        doc: 'features/watch-running-test',
      },
      {
        title: 'Assist a running test',
        summary:
          "Your clicks and keys on the page of a test running on your machine, from the desktop app's tray, while it goes on: one person at a time, shown to every viewer, the attempt left out of flaky scores.",
        needs: ['desktop', 'fixtures'],
        where: "Assist on a watched worker's page in the desktop app's Local runs tray",
        doc: 'features/assist-running-test',
      },
      {
        title: 'End the test',
        summary:
          'End a stopped test where it stands, from the editor, the pause bar, Piwi Picker, the desktop app or an agent: the call it stopped before never runs, and Playwright reports the test as skipped.',
        needs: ['fixtures'],
        where:
          "End the test in the stopped line's hover, Piwi: End the test; Tools → Piwi → Run control → End the test in a JetBrains IDE",
        doc: 'features/end-the-test',
      },
      {
        title: 'AI steps',
        summary: 'Author and replay natural-language test steps an LLM turns into Playwright actions.',
        needs: ['llm'],
        where: 'Reporter config',
        doc: 'features/ai-steps',
      },
    ],
  },
  {
    title: 'Editor extensions',
    section: 'tools',
    intro:
      'Piwi in VS Code and the JetBrains IDEs: record a test at the cursor, run it and stop it at a breakpoint, and read the latest CI failures at the lines that failed.',
    features: [
      {
        title: 'Editor extensions',
        summary:
          'In VS Code and the JetBrains IDEs: the latest CI failures at their lines with the heal as a quick fix, the tests behind each locator and file, and the locators an unsaved change breaks.',
        needs: ['editor'],
        where: 'VS Code extension, JetBrains plugin',
        doc: 'features/editors',
      },
      {
        title: 'Editor connection',
        summary:
          'Connect the editor extensions to your instance: the connection the reporter uses, or a browser sign-in that creates a key for the editor, saved for that instance only.',
        needs: ['editor'],
        where: 'Piwi: Connect…; Settings → Tools → Piwi in a JetBrains IDE',
        doc: 'features/editor-connection',
        part: 'Set up',
      },
      {
        title: 'JetBrains plugin',
        summary:
          'The editor extensions in WebStorm, IntelliJ IDEA Ultimate, Rider and the other JetBrains IDEs with the LSP API: what the plugin needs, the failures in its tool window, Code Vision above the code, and its actions under Tools → Piwi.',
        needs: ['editor'],
        where: 'JetBrains IDEs: Tools → Piwi, the Piwi tool window',
        doc: 'features/jetbrains',
        part: 'Set up',
      },
      {
        title: 'Remote development',
        summary:
          'The editor extensions in a remote VS Code window (Remote SSH, WSL, Dev Containers, Codespaces) or on a JetBrains Gateway backend, with their runs reached from Piwi Picker through a forwarded port.',
        needs: ['editor'],
        where: 'A remote VS Code window; a JetBrains Gateway backend',
        doc: 'guide/remote-development',
        part: 'Set up',
      },
      {
        title: 'Record tests from the editor',
        summary:
          "A browser your project's own Playwright opens from VS Code or a JetBrains IDE, and each step you take there written at the cursor as you go, with verified locators and calls to your page objects.",
        needs: ['editor'],
        where: 'Piwi: Record here…; Tools → Piwi → Record here… in a JetBrains IDE',
        doc: 'features/editor-recording',
        part: 'Write',
      },
      {
        title: 'Recorded code',
        summary:
          "What a recording from the editor writes: locators verified on the page, a wait for each new page, the imports it needs, calls to your page objects and passwords read from the environment, shaped for the whole repository by the '@piwi' options in the Playwright config.",
        needs: ['editor'],
        where: "playwright.config.ts → '@piwi' → codegen",
        doc: 'features/recorded-code',
        part: 'Write',
      },
      {
        title: 'Runs from the editor',
        summary:
          "Run tests from VS Code or a JetBrains IDE, follow the run in the status bar, and see its results laid over the latest CI run's failures within a second of its end.",
        needs: ['editor'],
        where: 'Piwi: Run the tests that reach this file, Piwi: Run a saved selection…; the status bar',
        doc: 'features/editor-runs',
        part: 'Run and debug',
      },
      {
        title: 'Test card',
        summary:
          'Hover a test in VS Code or click its result in a JetBrains IDE: its latest runs as a strip, each linked to its run, how many passed, its median duration, its last failure, its owner, tags and quarantine.',
        needs: ['editor'],
        where: "The test's hover in VS Code; a click on its result icon in a JetBrains IDE",
        doc: 'features/editor-test-card',
        part: 'Run and debug',
      },
      {
        title: "The editor's status bar",
        summary:
          "The Piwi item in VS Code's or a JetBrains IDE's status bar: the latest run of your branch or the run in progress, for the config of the file you edit, red only for a new failure a run you started from the editor produced.",
        needs: ['editor'],
        where: 'The status bar of VS Code or a JetBrains IDE; piwi.statusBarAlert',
        doc: 'features/editor-status-bar',
        part: 'Run and debug',
      },
      {
        title: 'Runs started outside Piwi',
        summary:
          "A Playwright run you start yourself, in a terminal or with a JetBrains IDE's own Run, in a folder of your editor's workspace, follows that editor window: it takes its controls as a run Piwi started does, and its breakpoints with piwi.breakpoints set to Every run.",
        needs: ['fixtures'],
        where:
          "npx playwright test in a terminal of the workspace, or a JetBrains IDE's gutter Run and Playwright run configurations; PIWI_EDITOR=off runs it alone",
        doc: 'features/terminal-runs',
        part: 'Run and debug',
      },
      {
        title: 'Breakpoints in the browser',
        summary:
          "Set a breakpoint in VS Code or a JetBrains IDE: the next test you debug with Piwi pauses there in a headed browser, with Piwi's bar to resume, step, or pick a locator that replaces the one on that line.",
        needs: ['fixtures', 'editor'],
        where: "The editor's breakpoints; piwi.breakpoints, or Settings → Tools → Piwi in a JetBrains IDE",
        doc: 'features/editor-breakpoints',
        part: 'Run and debug',
      },
      {
        title: 'Pause and step from the editor',
        summary:
          'Pause a run Piwi started from VS Code or a JetBrains IDE, step it call by call, run it to the cursor, resume or finish it, with the paused line marked in the editor and your breakpoints applied as you change them.',
        needs: ['fixtures', 'editor'],
        where:
          'Piwi: Pause the run, Resume the run, Step to the next call, Run to the cursor; Tools → Piwi → Run control in a JetBrains IDE',
        doc: 'features/editor-run-control',
        part: 'Run and debug',
      },
      {
        title: 'Code from a pause',
        summary:
          "At a test paused or failed in a run Piwi started, an assertion, a region's ARIA snapshot or a mock of a request the page made written above the stopped line, a locator picked or steps recorded there, and the count of the locator at the cursor on the stopped page.",
        needs: ['fixtures', 'editor'],
        where:
          "The paused line's CodeLens in VS Code, Piwi: Write code at the stop…; its inlay and Tools → Piwi → Run control in a JetBrains IDE",
        doc: 'features/editor-stop-code',
        part: 'Run and debug',
      },
      {
        title: 'Debug in my editor',
        summary:
          "From a failure's page, the failing line opened in VS Code or a JetBrains IDE and, once you say yes there, the test run headed with one worker to stop at that line, the locator healing's suggestion outlined on the page.",
        needs: ['fixtures', 'editor'],
        where: "Execution → Source, beside the failing line's frame",
        doc: 'features/debug-in-editor',
        part: 'Run and debug',
      },
      {
        title: 'Failures in the editor',
        summary:
          "The latest CI run's failures at the lines that failed, with the heal and the fix plan as quick fixes, your local runs laid over them, each failing line followed through your edits, and the failures view as a tree.",
        needs: ['editor'],
        where: 'The Problems panel; the Failures view in VS Code, the Piwi tool window in a JetBrains IDE',
        doc: 'features/editor-failures',
        part: 'Read results',
      },
      {
        title: 'Coverage in the editor',
        summary:
          'The lines your tests ran, marked in VS Code and the JetBrains IDEs, Rider included: the lines run and not run, the tests behind each function and line, and the lines changed since the coverage run.',
        needs: ['fixtures', 'backend', 'editor'],
        where:
          'Application files in the editor; Piwi: Show or hide the coverage marks, under Tools → Piwi in a JetBrains IDE',
        doc: 'features/editor-coverage',
        part: 'Read results',
      },
      {
        title: 'CI runs in your editor',
        summary:
          "A CI run of your branch while it runs, read-only beside your own: its tests and progress, the line each running test is at, and its pages from the team instance's live view.",
        needs: ['editor'],
        where: "The CI Runs view of VS Code's Piwi panel; the CI run tab of the Piwi tool window in a JetBrains IDE",
        doc: 'features/editor-ci-runs',
        part: 'Read results',
      },
      {
        title: 'Open in editor',
        summary: 'Every source path in the dashboard jumps to that file and line in VS Code or JetBrains.',
        needs: [],
        where: 'any source path',
        doc: 'features/ide-integration',
        part: 'Read results',
      },
    ],
  },
  {
    title: 'Browser extension',
    section: 'tools',
    intro:
      'Piwi Picker, in Chrome, Edge and Firefox: pick and lint locators on the live page, record a flow as a spec, and turn a bug you reproduce into a failing test. It works with no instance.',
    features: [
      {
        title: 'Browser extension',
        summary:
          'Record tests and bug reports, build and lint locators, and copy context for an agent, straight from the page.',
        needs: ['extension'],
        where: 'Browser extension',
        doc: 'features/extension',
      },
      {
        title: 'Extension connection',
        summary:
          'Connect Piwi Picker to your instance in one click, and keep the URL patterns that tell it which project a page belongs to on the instance, for the whole team.',
        needs: ['extension'],
        where: 'Browser extension → Settings; Project → Settings → Browser extension → URL patterns',
        doc: 'features/extension-connection',
        part: 'Set up',
      },
      {
        title: 'Piwi Picker and your editor',
        summary:
          'One pairing reaches every VS Code and JetBrains window on your machine: the editor proves it holds the token before Piwi Picker sends it, a window opened later is found within seconds, and the Runs window says how each paired tool stands.',
        needs: ['extension', 'editor'],
        where: 'Browser extension → Settings → Editor',
        doc: 'features/editor-pairing',
        part: 'Set up',
      },
      {
        title: 'Pick an element',
        summary:
          'The ranked Playwright locators of one element of the live page, each checked against it, with the action, the assertion and a block of context for a coding agent.',
        needs: ['extension'],
        where: 'Browser extension → Pick an element',
        doc: 'features/pick-an-element',
        part: 'On the page',
      },
      {
        title: 'Record a test',
        summary:
          'Clicks and fills across a site recorded into a runnable Playwright test, with checks of what the page shows and its evidence, paused, titled and replayed before you copy it.',
        needs: ['extension'],
        where: 'Browser extension → Record',
        doc: 'features/record-actions',
        part: 'On the page',
      },
      {
        title: 'Lint overlay',
        summary: 'The buttons, links and fields of a page no stable locator finds alone, each with the test id to add.',
        needs: ['extension'],
        where: 'Browser extension → Pick → Lint overlay',
        doc: 'features/lint-overlay',
        part: 'On the page',
      },
      {
        title: 'Tested elements',
        summary:
          'On a live page, the elements your tests reach and through which tests, the buttons, links and fields none reaches, and the brittle locators to replace.',
        needs: ['extension'],
        where: 'Browser extension → Tests → Tested elements',
        doc: 'features/tested-elements',
        part: 'On the page',
      },
      {
        title: 'Developer tools',
        summary:
          "Beside the browser's DevTools: the ranked, verified locators of the element selected in the Elements panel.",
        needs: ['extension'],
        where: 'DevTools → Elements → Piwi',
        doc: 'features/devtools',
        part: 'DevTools',
      },
      {
        title: 'Mock and slow down requests',
        summary:
          'A request the page made written as a page.route mock for a test, or slowed down or failed in your own tab, from DevTools.',
        needs: ['extension'],
        where: 'DevTools → Piwi → Network',
        doc: 'features/mock-requests',
        part: 'DevTools',
      },
      {
        title: 'Record a bug report',
        summary:
          'Record the steps to a bug, mark what the page should show instead of what it shows, and get a failing Playwright test, a Markdown report and the evidence, from the browser.',
        needs: ['extension'],
        where: 'Browser extension → Record → Check an element',
        doc: 'features/report-a-bug',
        part: 'Bugs',
      },
      {
        title: 'Replay a recording',
        summary:
          'Play a recording or a bug report again in a tab, on your own dev server, and see whether the bug shows there; or run its steps with Playwright in the desktop app.',
        needs: ['extension'],
        where: 'Browser extension → Tests → Replay',
        doc: 'features/replay-a-bug-report',
        part: 'Bugs',
      },
      {
        title: 'Bug reports on your instance',
        summary:
          'Reports sent from Piwi Picker kept with their steps and evidence, each rendered as a failing test for your project and followed through its runs until the fix holds.',
        needs: ['extension'],
        where: 'Project → More actions → Bug reports',
        doc: 'features/bug-reports',
        part: 'Bugs',
      },
      {
        title: 'Runs window',
        summary:
          "A window beside the test's browser that pauses, steps and resumes the tests your editor runs, writes code from a stop through the editor, and shows a headless test's page live, to click, type and pick a locator on.",
        needs: ['fixtures', 'extension'],
        where: 'Browser extension → Tests → Runs',
        doc: 'features/runs-window',
      },
    ],
  },
  {
    title: 'Desktop app',
    section: 'tools',
    intro:
      'The dashboard as a local app, with no Docker and no Node: it receives your local runs, runs tests from its window, and takes the runs a team instance asks of your machine.',
    features: [
      {
        title: 'Desktop app',
        summary: 'A local instance in a desktop shell — run tests, reproduce and bisect, with one-click MCP wiring.',
        needs: ['desktop'],
        where: 'Desktop app',
        doc: 'features/desktop',
      },
      {
        title: 'Run on this computer',
        summary:
          "The run button in the desktop app's window: a run's, an execution's, a cluster's or a test's tests run in the project's linked folder in one click, or from the run dialog with their options, beside the project's CI actions.",
        needs: ['desktop'],
        where: 'Desktop app → the run button of a run, an execution, a cluster or a test',
        doc: 'features/run-on-this-computer',
      },
      {
        title: 'Desktop app runs',
        summary:
          "The tests the desktop app runs, paused, stepped and watched live from its window, with a pick on the stopped page's image and the code a stop makes, to copy.",
        needs: ['desktop', 'fixtures'],
        where: 'Desktop app → Local runs',
        doc: 'features/desktop-runs',
      },
      {
        title: 'Local runs tray',
        summary:
          "Every run the desktop app starts, counted as its own process counts its tests, a failed run's end leading to its first failure, one line a run in the compact list, and all of it kept through a reload.",
        needs: ['desktop'],
        where: 'Desktop app → Local runs',
        doc: 'features/local-runs-tray',
      },
      {
        title: 'Runs window in the desktop app',
        summary:
          "Every worker of a run live as a tile, each at the pace and size it shows at, one worker large with its controls on a click, and the run's timeline of tests per worker under them.",
        needs: ['desktop', 'fixtures'],
        where: 'Desktop app → Local runs → Runs window',
        doc: 'features/desktop-runs-window',
      },
      {
        title: 'Tests panel in the desktop app',
        summary:
          "A linked folder's tests as Playwright lists them, searched and filtered by their last result, run once or again each time a file they reach changes, the last failures first and flaky tests three times.",
        needs: ['desktop'],
        where: 'Desktop app → Runs window → Tests',
        doc: 'features/desktop-tests-panel',
      },
      {
        title: 'Run on my machine',
        summary:
          'Ask the desktop app or Piwi Runner on your own machine to run tests from the dashboard; the app asks before every run, and the run it reports is yours alone, kept out of everything the team sees. Experimental, off by default.',
        needs: ['admin'],
        where: 'Settings → Capabilities; Settings → Account → Connected apps',
        doc: 'features/run-on-my-machine',
      },
      {
        title: 'Compare with team instance',
        summary:
          'A test that fails in the desktop app shows how it does in your team instance’s CI: the same error seen there, the results of each environment, and what differs from the closest CI pass.',
        needs: ['desktop'],
        where: 'Desktop app → a failing execution → Team CI',
        doc: 'features/compare-with-team',
      },
      {
        title: 'Piwi Runner',
        summary:
          'A small app that takes Run on my machine requests without the dashboard: it asks before every run, runs it in your folder and stays in the tray.',
        needs: ['admin'],
        where: 'Piwi Runner',
        doc: 'features/piwi-runner',
      },
      {
        title: 'Connected apps',
        summary:
          'Every app you connected from its own window, Piwi Picker, an editor, the desktop app or Piwi Runner, with how each stands, why one cannot be reached, and Revoke.',
        needs: [],
        where: 'Settings → Account → Connected apps',
        doc: 'features/connected-apps',
      },
    ],
  },
  {
    title: 'Coding agents',
    section: 'tools',
    intro:
      'Your test history as tools a coding agent calls, the workflows that tell it what to do with them, and the runs on your machine for it to follow and steer.',
    features: [
      {
        title: 'MCP server',
        summary:
          'A Model Context Protocol server that gives coding agents tools over your runs, failures and diagnoses, mostly read-only.',
        needs: [],
        where: 'Settings → MCP server',
        doc: 'features/mcp',
      },
      {
        title: 'Agent skills',
        summary: 'Installable skills that teach a coding agent the Piwi failure-fixing workflow end to end.',
        needs: [],
        where: 'reporter CLI (`piwi skills`)',
        doc: 'features/agent-skills',
      },
      {
        title: 'Run control for agents',
        summary:
          'The test runs your editor or the desktop app starts, served to a coding agent on your machine as MCP tools: it follows a run, stops it, reads the stopped page as its ARIA snapshot, acts on it by ref and has Piwi write the code there, through the editor, or make it to copy in the desktop app.',
        needs: ['fixtures'],
        where:
          'The Piwi runs MCP server, listed in VS Code; Tools → Piwi in a JetBrains IDE; the desktop app’s MCP server',
        doc: 'features/agent-run-control',
      },
      {
        title: 'Test functions catalog',
        summary: 'The reusable helpers and page-object methods your suite calls, catalogued with their parameters.',
        needs: [],
        where: 'Project → More actions → Test functions',
        doc: 'features/test-functions',
      },
    ],
  },
  {
    title: 'Command line',
    section: 'tools',
    intro:
      'The `piwi` command the reporter package installs: wire a project up, gate a CI job, run a saved selection, reproduce a flaky test, write a spec from a recording.',
    features: [
      {
        title: 'Command line',
        summary:
          'What each `piwi` command is for, by the moment you reach for it: setting up, in CI, choosing the tests, chasing a flake, writing a test.',
        needs: [],
        where: 'Terminal (`npx @piwitests/reporter <command>`)',
        doc: 'features/command-line',
      },
    ],
  },
  {
    title: 'Trends and reports',
    intro:
      'The same numbers over weeks and months, and in front of people who never open the dashboard: dashboards, scheduled quality reports, markers for what you changed, and alerts.',
    features: [
      {
        title: 'Analytics',
        summary:
          'Cross-project trends (portfolio health, wasted CI time, pass-rate heatmap, browser matrix, insights feed) over any period against any other, from daily rollups that outlive retention.',
        needs: [],
        where: 'Analytics',
        doc: 'features/analytics',
      },
      {
        title: 'Dashboards',
        summary:
          'Your own arrangement of widgets with its own filters and period, private or shared, refreshed live and shown in TV mode on a wall screen; a shared dashboard shows nobody a project they cannot open.',
        needs: [],
        where: 'Analytics → dashboard switcher, Edit, Duplicate; Analytics → Manage dashboards',
        doc: 'features/dashboards',
      },
      {
        title: 'Quality reports',
        summary:
          'The analytics page as a document for stakeholders: a rule-based verdict, headline numbers, the trend, what is being done and the risks, as PDF, HTML, Markdown or Excel, sent on a schedule by email, Slack or webhook and kept as snapshots.',
        needs: [],
        where: 'Analytics → Quality report, Schedule…; Project → Quality report; Quality reports',
        doc: 'features/quality-reports',
      },
      {
        title: 'Timeline markers',
        summary: 'Your deploys and infra changes overlaid on the trend charts, so a step change has a cause.',
        needs: [],
        where: 'Project → Runs chart → Markers',
        doc: 'features/timeline-markers',
      },
      {
        title: 'Notifications & alerts',
        summary: 'Email, Slack, webhook and browser channels with per-project subscriptions, digests and mute.',
        needs: [],
        where: 'Settings → Notifications',
        doc: 'features/notifications',
      },
    ],
  },
  {
    title: 'Self-hosting',
    section: 'self-hosting',
    intro: 'Operate a shared, self-hosted instance for a team.',
    features: [
      {
        title: 'Authentication & roles',
        summary:
          'Optional sign-in with Google/GitHub OAuth, the Administrator and Member instance roles, and five project roles granted to users or groups.',
        needs: ['admin'],
        where: 'Settings → Users',
        doc: 'operate/authentication',
      },
      {
        title: 'Access, roles and groups',
        summary:
          'Give each person the rights their job needs, project by project, through five project roles granted to users or groups; a Project admin manages the members of their own projects.',
        needs: ['admin'],
        where: 'Settings → Permissions, Settings → Groups; Project → Settings → Members',
        doc: 'operate/project-access',
      },
      {
        title: 'API keys',
        summary:
          'Long-lived tokens that let the reporter, CI and scripts sign in, shown once and revocable at any time.',
        needs: [],
        where: 'Settings → Account; Settings → Users',
        doc: 'operate/api-keys',
      },
      {
        title: 'Audit log',
        summary:
          'Who signed in, who changed a password, who gave, changed or removed access, and who changed settings, credentials and connections, with the address each change came from; a project’s admins read its history.',
        needs: ['admin'],
        where: 'Settings → Audit log; Project → Settings → Members',
        doc: 'operate/audit-log',
      },
      {
        title: 'Two-factor sign-in',
        summary:
          'A code from an authenticator app at every sign-in, after the password or GitHub or Google, with recovery codes, a trusted browser for 30 days, an administrator’s reset, and a requirement of administrators or everyone.',
        needs: [],
        where: 'Settings → Account; Settings → Users',
        doc: 'operate/two-factor-sign-in',
      },
      {
        title: 'Choose what you use',
        summary:
          'Turn on the capabilities the instance and each project use and decline the rest, so the dashboard stops showing what nobody set up.',
        needs: ['admin'],
        where: 'Settings → Capabilities; Project → Settings → Capabilities',
        doc: 'operate/capabilities',
      },
      {
        title: 'Localization',
        summary: 'Each viewer’s date and time format and time zone, and the instance default an administrator sets.',
        needs: [],
        where: 'Settings → Localization',
        doc: 'operate/localization',
      },
      {
        title: 'Data retention & cleanup',
        summary: 'Cap how much run history you keep, with a nightly sweep and manual bulk cleanup.',
        needs: ['admin'],
        where: 'Settings → Storage',
        doc: 'operate/storage#data-retention',
      },
      {
        title: 'Backup & restore',
        summary: 'What to copy for a safe backup of the database and file storage, and how to restore it.',
        needs: ['admin'],
        where: 'operator (filesystem)',
        doc: 'operate/backup-restore',
      },
      {
        title: 'Metrics and rollup export',
        summary:
          'The metric catalog as OpenMetrics for Prometheus and Grafana, and the daily rollups as JSON or CSV for BI tools; both pulled by your tools, never pushed.',
        needs: ['admin'],
        where: '`/api/metrics`; rollup export',
        doc: 'operate/metrics',
      },
      {
        title: 'Tracing with OpenTelemetry',
        summary:
          'A trace of every request the server serves, with each SQL statement it ran, sent to an OpenTelemetry collector you run.',
        needs: ['admin'],
        where: 'operator (`OTEL_EXPORTER_OTLP_ENDPOINT`)',
        doc: 'operate/tracing',
      },
    ],
  },
];

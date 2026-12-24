/**
 * The demo examples: concrete screens of the live demo that a docs page links
 * to. A feature page renders its own with `<DemoExamples />`, under its
 * `## Try it in the demo` heading.
 *
 * Plain ESM so the seed generator's world (plain Node), the tests and the docs
 * site (through the `#shared` alias) read the same file. Each entry's
 * `expect` says what the generated seed must hold for its route to show what
 * `shows` promises; `tests/unit/demo-seed-consistency.test.ts` checks every one
 * against the seed, so a seed change that moves an id fails there, naming the
 * example. The demo's guided tour states what its stops open in the same
 * vocabulary (`app/utils/demo-tour/profiles.ts`), and so do the guide anchors'
 * samples (`shared/guide-anchors/`), checked the same way. An example on a page
 * that shows no single entity (Home, Analytics, Settings) expects nothing. The
 * vocabulary is closed:
 *
 * - `testCase: { id, title }`, `execution: { id, title }`, `project: { id, name }`,
 *   `cluster: { id, story }`, `run: { id, project }`: the entity the route opens
 *   (its id is the one in the route), by id and by what identifies it in the
 *   seed (a test title, the title of the execution's test, a project name, a
 *   failure story key, the run's project name).
 * - `diagnosis: 'with-patch' | 'none'`: the cluster has a completed stored AI
 *   diagnosis with a suggested patch, or no stored diagnosis at all.
 * - `fixLanded: true`: the cluster's fix has landed.
 * - `issue: { key, status }`: the cluster is tracked in the Jira issue with that
 *   key, in that status: its known issue, the one its pages show (its newest
 *   tracker link, else the oldest link from its tests still open, else the
 *   oldest link from its tests).
 * - `declaredMore: n`: the cluster's links end with *and n more named by its
 *   tests*.
 * - `lab`: the test's Flake Lab state (`#shared/flake-lab`'s `FlakeLabTestState`).
 * - `labArm: { failed, runs }`: the test's newest Flake Lab experiment ran its
 *   first arm after the control that many times, failing that many as the test does.
 * - `resources: 'leaky' | { leakedTests }`: the run's resource report names at
 *   least one leak; with `leakedTests`, its leaks span that many tests.
 * - `incident: true | { failed, executed }`: the run is flagged as an
 *   environment incident; with counts, that many of that many tests failed.
 * - `errorSays: string[]`: the execution's error, else the error of the
 *   cluster's executions, holds each string.
 * - `shards: { count, workers }`: the run ran on that many shards, each with
 *   that many workers.
 * - `coverageGap: 'restarted' | 'unreachable'`: part of the run's server
 *   coverage is missing, for that reason: a backend restarted during the run,
 *   or was unreachable at its end.
 * - `gaps: { detectors }`: the project has an open scenario gap (or finding)
 *   from each named detector.
 * - `suspects: { path, granularity? }`: the cluster's suspect lines start
 *   with that file, at that granularity when one is given: its story's failing
 *   tests recorded coverage of it (with lines for `lines`), and the demo's
 *   canned changes change it.
 * - `coverage: { serverFiles, browserFiles, runCoverage? }`: the execution
 *   recorded coverage of that many server files, each with executed lines, and
 *   that many browser files; with `runCoverage`, its run's own coverage holds
 *   each of those server files with its executable lines.
 * - `fileCoverage: { path, tests, executable? }`: on the project's default
 *   branch, that many tests recorded coverage of the file, every one by line
 *   at a git blob; with `executable`, a run's coverage holds the file's
 *   executable lines at that blob.
 * - `combinedCoverage: { suites, filesWithoutData }`: the project's newest
 *   commit with coverage reports combines that many suites (its reports, and
 *   `e2e` when a complete run of the commit recorded run coverage), and its
 *   inventory names that many files no suite names.
 * - `supersededCoverage: { branch, carried }`: the branch's two newest commits
 *   with coverage reports share a suite, so the newer supersedes the older's
 *   report of it, and the older alone has `carried`, which the newer carries
 *   forward from it.
 * - `insight: 'divergence' | 'path-variation'`: the coverage insight the route
 *   shows holds: the execution failed with coverage and its test has an
 *   earlier passing execution with coverage; or the test has at least 8
 *   executions with coverage.
 */

import { DEMO_CLUSTERS, DEMO_EXECUTIONS, DEMO_RUNS, DEMO_TESTS } from './demo-refs.mjs';

/** @type {readonly import('./demo-examples.d.mts').DemoExample[]} */
export const DEMO_EXAMPLES = [
  {
    id: 'environment-incident-run',
    doc: 'features/environment-incidents',
    title: 'E2E Checkout › a run against staging while it was down',
    shows:
      '18 of the 19 tests that ran failed navigating to staging, so the run is an environment incident: not counted, with one incident marker.',
    route: `/test-runs/${DEMO_RUNS.checkoutIncident}`,
    expect: {
      run: { id: DEMO_RUNS.checkoutIncident, project: 'e2e-checkout' },
      incident: { failed: 18, executed: 19 },
    },
  },
  {
    id: 'ai-diagnosis-stored',
    doc: 'features/ai-diagnosis',
    title: 'Web Dashboard › Users table paginates 25 rows per page',
    shows:
      'A stored diagnosis traces the 50 user rows (51 with the header) to the API’s default page size and suggests a patch; the fix has since landed.',
    route: `/failure-clusters/${DEMO_CLUSTERS['users-table-page-size']}`,
    expect: {
      cluster: { id: DEMO_CLUSTERS['users-table-page-size'], story: 'users-table-page-size' },
      diagnosis: 'with-patch',
      fixLanded: true,
    },
  },
  {
    id: 'suspect-lines-server',
    doc: 'features/ai-diagnosis',
    title: 'Web Dashboard › Users table paginates 25 rows per page',
    shows:
      'The dashboard’s ASP.NET Core API records server coverage by line: of the 13 lines changed in the range, the failing test ran 3, the statements of UsersEndpoints.cs that size, fetch and return the page, which two passing tests ran too; the What changed line names them, the diff marks them, and the diagnosis context and the fix plan list them.',
    route: `/failure-clusters/${DEMO_CLUSTERS['users-table-page-size']}`,
    expect: {
      cluster: { id: DEMO_CLUSTERS['users-table-page-size'], story: 'users-table-page-size' },
      suspects: { path: 'api/Users/UsersEndpoints.cs', granularity: 'lines' },
    },
  },
  {
    id: 'suspect-lines-cluster',
    doc: 'features/ai-diagnosis',
    title: 'UI Components › Modal opens and closes correctly',
    shows:
      'Browser coverage names files: of the two files changed in the range, the failing modal tests ran the modal controller and no passing test did, so its whole hunk heads the suspect lines on the What changed line, its card and the diagnosis context.',
    route: `/failure-clusters/${DEMO_CLUSTERS['modal-never-opens']}`,
    expect: {
      cluster: { id: DEMO_CLUSTERS['modal-never-opens'], story: 'modal-never-opens' },
      suspects: { path: 'src/components/modal-controller.ts', granularity: 'files' },
    },
  },
  {
    id: 'execution-coverage-server',
    doc: 'features/code-reach',
    title: 'Web Dashboard › Users table paginates 25 rows per page: the server lines this test ran',
    shows:
      'The Source tab’s Coverage section lists the five files of the ASP.NET Core API the test ran, 20 lines, the users endpoints first with the suspect lines it ran, then the three browser files of the users page; open a server file to read its source with the lines the test ran marked, and the executable lines it did not run in a lighter mark.',
    route: `/test-run-cases/${DEMO_EXECUTIONS.usersTablePageSize}?evidence=source`,
    expect: {
      execution: { id: DEMO_EXECUTIONS.usersTablePageSize, title: 'Users table paginates 25 rows per page' },
      coverage: { serverFiles: 5, browserFiles: 3, runCoverage: true },
    },
  },
  {
    id: 'file-coverage-server',
    doc: 'features/code-reach',
    title: 'Web Dashboard › UsersEndpoints.cs: which tests run each line',
    shows:
      'The users endpoints of the ASP.NET Core API at the version its tests ran, each line marked with how many of the three users tests ran it and the executable lines none runs; select a line to list the tests that ran it, with their latest outcome.',
    route: '/projects/5/coverage?file=api/Users/UsersEndpoints.cs',
    expect: {
      project: { id: 5, name: 'web-dashboard' },
      fileCoverage: { path: 'api/Users/UsersEndpoints.cs', tests: 3, executable: true },
    },
  },
  {
    id: 'run-coverage-incomplete',
    doc: 'features/server-coverage',
    title: 'Web Dashboard › a run whose backend restarted',
    shows:
      'The ASP.NET Core API restarted halfway through the run: its header says the coverage is incomplete, and the commit’s combined coverage notes that its e2e suite may read low.',
    route: `/test-runs/${DEMO_RUNS.dashboardCoverageRestart}`,
    expect: { run: { id: DEMO_RUNS.dashboardCoverageRestart, project: 'web-dashboard' }, coverageGap: 'restarted' },
  },
  {
    id: 'combined-coverage',
    doc: 'features/combined-coverage',
    title: 'Web Dashboard › every suite’s coverage of one commit',
    shows:
      'The back end’s and the front end’s unit tests and the Playwright run of one commit, counted on the span table’s lines: the share each suite ran, a folder’s files, and the two tracked files no suite names.',
    route: '/projects/5/coverage',
    expect: { project: { id: 5, name: 'web-dashboard' }, combinedCoverage: { suites: 3, filesWithoutData: 2 } },
  },
  {
    id: 'combined-coverage-notes',
    doc: 'features/combined-coverage',
    title: 'Web Dashboard › a branch’s coverage, carried and superseded',
    shows:
      'The newest push of develop uploaded the front end’s unit tests only: the notes above its numbers say the back end’s suite is carried from the push before, and link to it, whose file detail went when this push arrived: it keeps only its totals.',
    route: '/projects/5/coverage?branch=develop',
    expect: {
      project: { id: 5, name: 'web-dashboard' },
      supersededCoverage: { branch: 'develop', carried: 'unit-back' },
    },
  },
  {
    id: 'coverage-divergence-order-flake',
    doc: 'features/coverage-insights',
    title: 'Web Dashboard › toggles dark mode: a failed attempt against its last pass',
    shows:
      'The Source tab compares the failed first attempt with the test’s last passing run: in the preferences endpoints, only the failure ran the conflict handler that keeps the stored theme, and only the pass published the change; open the file to see both marked.',
    route: `/test-run-cases/${DEMO_EXECUTIONS.darkModeFailedAttempt}?evidence=source`,
    expect: {
      execution: { id: DEMO_EXECUTIONS.darkModeFailedAttempt, title: 'toggles dark mode' },
      coverage: { serverFiles: 5, browserFiles: 0 },
      insight: 'divergence',
    },
  },
  {
    id: 'path-variation-order',
    doc: 'features/coverage-insights',
    title: 'Web Dashboard › toggles dark mode: a path that depends on the tests before it',
    shows:
      'Its Path variation card: in the 3 executions that started before updates the organization name finished, it ran the conflict handler, and only those failed, so its flaky root cause is order.',
    route: `/test-cases/${DEMO_TESTS.darkMode}`,
    expect: { testCase: { id: DEMO_TESTS.darkMode, title: 'toggles dark mode' }, insight: 'path-variation' },
  },
  {
    id: 'issue-tracked-cluster',
    doc: 'features/issue-tracking',
    title: 'API Integration › POST /auth/login returns 200 with valid credentials',
    shows:
      'The login 500 is tracked in DEMO-42, filed from Piwi and In Progress in Jira; its key follows the failure to its executions and the inbox.',
    route: `/failure-clusters/${DEMO_CLUSTERS['auth-login-500']}`,
    expect: {
      cluster: { id: DEMO_CLUSTERS['auth-login-500'], story: 'auth-login-500' },
      issue: { key: 'DEMO-42', status: 'In Progress' },
    },
  },
  {
    id: 'declared-issue-links',
    doc: 'features/issue-tracking',
    title: 'E2E Checkout › should complete checkout with Apple Pay',
    shows:
      'Its test names three DEMO issues with piwi:issue: DEMO-57 and DEMO-61 are linked from the test’s annotation, DEMO-64 is not in Jira, and DEMO-61 is Done, so the known issue is DEMO-57.',
    route: `/failure-clusters/${DEMO_CLUSTERS['checkout-email-renamed']}`,
    expect: {
      cluster: { id: DEMO_CLUSTERS['checkout-email-renamed'], story: 'checkout-email-renamed' },
      issue: { key: 'DEMO-57', status: 'In Progress' },
      declaredMore: 1,
    },
  },
  {
    id: 'declared-issue-tag-link',
    doc: 'features/issue-tracking',
    title: 'E2E Checkout › should complete checkout with PayPal',
    shows:
      'Its tag DEMO-52 names a Bug, linked with the chip From the tag; the credit card test’s tag DEMO-53 names a Task, which the binding’s issue type leaves out, so it is neither linked nor counted.',
    route: `/failure-clusters/${DEMO_CLUSTERS['checkout-pay-timeout']}`,
    expect: {
      cluster: { id: DEMO_CLUSTERS['checkout-pay-timeout'], story: 'checkout-pay-timeout' },
      issue: { key: 'DEMO-52', status: 'To Do' },
      declaredMore: null,
    },
  },
  {
    id: 'ai-diagnosis-simulated',
    doc: 'features/ai-diagnosis',
    title: 'E2E Checkout › should complete checkout with Apple Pay',
    shows:
      'No stored diagnosis: the Diagnose with AI button streams a simulated one, built from the cluster’s own data.',
    route: `/failure-clusters/${DEMO_CLUSTERS['checkout-email-renamed']}`,
    expect: {
      cluster: { id: DEMO_CLUSTERS['checkout-email-renamed'], story: 'checkout-email-renamed' },
      diagnosis: 'none',
    },
  },
  {
    id: 'flake-lab-reproduced',
    doc: 'features/flake-lab',
    title: 'E2E Checkout › should apply discount code',
    shows: 'A cart delay reproduced it 3 times in 4 against a clean control.',
    route: `/test-cases/${DEMO_TESTS.discountCode}?tab=flakiness`,
    expect: { testCase: { id: DEMO_TESTS.discountCode, title: 'should apply discount code' }, lab: 'reproduced' },
  },
  {
    id: 'flake-lab-verified-fix',
    doc: 'features/flake-lab',
    title: 'UI Components › Table pagination works correctly',
    shows:
      'One suspect reproduced it and one did not, a first fix still failed and the second is verified, so its quarantine is proposed for release.',
    route: `/test-cases/${DEMO_TESTS.tablePagination}?tab=flakiness`,
    expect: {
      testCase: { id: DEMO_TESTS.tablePagination, title: 'Table pagination works correctly' },
      lab: 'verified',
    },
  },
  {
    id: 'flake-lab-tab',
    doc: 'features/flake-lab',
    title: 'E2E Checkout › Flake Lab tab',
    shows: 'Where each flaky test of the project stands in the lab, and the command it needs next.',
    route: '/projects/1?tab=flake-lab',
    expect: { project: { id: 1, name: 'e2e-checkout' } },
  },
  {
    id: 'resources-leaky-run',
    doc: 'features/resource-leaks',
    title: 'Web Dashboard › the newest run’s Resources tab',
    shows:
      'A login fixture leaves a context open per test: each worker’s open pages climb test after test, and the machine runs short of CPU.',
    route: `/test-runs/${DEMO_RUNS.dashboardLeaks}?tab=resources`,
    expect: { run: { id: DEMO_RUNS.dashboardLeaks, project: 'web-dashboard' }, resources: 'leaky' },
  },
  {
    id: 'resources-leaky-timeline',
    doc: 'features/cpu-memory-disk',
    title: 'Web Dashboard › the newest run’s Timeline tab',
    shows:
      'Above the worker rows, the machine’s CPU and the run’s memory climb with the pages its login fixture leaves open; the line under the pointer gives their values at each moment.',
    route: `/test-runs/${DEMO_RUNS.dashboardLeaks}?tab=timeline`,
    expect: { run: { id: DEMO_RUNS.dashboardLeaks, project: 'web-dashboard' }, resources: 'leaky' },
  },
  {
    id: 'test-map-web-dashboard',
    doc: 'features/scenario-gaps',
    title: 'Web Dashboard › Gaps',
    shows:
      'Ten tests against a whole admin console: routes never seen failing, pages linked and never visited, declared routes nothing requests, a save that passed while the backend logged an error, page-object methods no test calls, and the team’s verdicts on them. In the Map view, map health shows probes short at 7 of 16 routes.',
    route: '/projects/5?tab=gaps',
    expect: {
      project: { id: 5, name: 'web-dashboard' },
      gaps: {
        detectors: [
          'success-only',
          'reachable-unvisited',
          'declared-never-hit',
          'single-covering-test',
          'passed-with-errors',
          'catalog-method-no-test-calls',
        ],
      },
    },
  },
  {
    id: 'probes-not-noticed',
    doc: 'features/probes',
    title: 'Web Dashboard › Gaps',
    shows:
      'Client probes the tests did not notice (an empty revenue response, a failed invitation, a stale organization name), an invite form that degraded when sendgrid failed, and a revenue page that threw when clickhouse failed.',
    route: '/projects/5?tab=gaps',
    expect: { project: { id: 5, name: 'web-dashboard' }, gaps: { detectors: ['not-noticed', 'not-handled'] } },
  },
  {
    id: 'first-failure-checkout',
    doc: 'guide/first-failure',
    title: 'E2E Checkout › should complete checkout with credit card',
    shows:
      'The Pay click times out: the situation block says since when, ties it to the quote request still in flight, and offers the diagnosed patch.',
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    expect: {
      execution: { id: DEMO_EXECUTIONS.payTimeoutLatest, title: 'should complete checkout with credit card' },
    },
  },
  {
    id: 'evidence-checkout-timeout',
    doc: 'features/evidence',
    title: 'E2E Checkout › should complete checkout with credit card',
    shows:
      'Every tab of the evidence card filled: the timeline marks the failing click, the Page diff shows the Pay button renamed and disabled.',
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`,
    expect: {
      execution: { id: DEMO_EXECUTIONS.payTimeoutLatest, title: 'should complete checkout with credit card' },
    },
  },
  {
    id: 'cluster-checkout-pay',
    doc: 'features/failure-clusters',
    title: 'E2E Checkout › the Pay button times out',
    shows:
      'Two checkout tests failing for one reason, in one cluster with its owner; a fix landed once and did not hold.',
    route: `/failure-clusters/${DEMO_CLUSTERS['checkout-pay-timeout']}`,
    expect: { cluster: { id: DEMO_CLUSTERS['checkout-pay-timeout'], story: 'checkout-pay-timeout' } },
  },
  {
    id: 'flaky-tests-checkout',
    doc: 'features/flaky-tests',
    title: 'E2E Checkout › Flaky tests',
    shows: 'The project’s flaky tests, each scored, with its root cause, top suspect and Quarantine button.',
    route: '/projects/1?tab=flaky-tests',
    expect: { project: { id: 1, name: 'e2e-checkout' } },
  },
  {
    id: 'flaky-test-suspects',
    doc: 'features/flaky-tests',
    title: 'E2E Checkout › should apply discount code',
    shows:
      'A flaky test’s suspects: a slower cart request in every one of its failures, and the experiment that reproduced it.',
    route: `/test-cases/${DEMO_TESTS.discountCode}?tab=flakiness`,
    expect: { testCase: { id: DEMO_TESTS.discountCode, title: 'should apply discount code' }, lab: 'reproduced' },
  },
  {
    id: 'run-changes-checkout',
    doc: 'features/run-changes',
    title: 'E2E Checkout › a run’s Changes tab',
    shows:
      'A run read against its baseline: the test that newly failed, the slower and faster tests, and the commits landed since.',
    route: `/test-runs/${DEMO_RUNS.checkoutChanges}?tab=changes`,
    expect: { run: { id: DEMO_RUNS.checkoutChanges, project: 'e2e-checkout' } },
  },
  {
    id: 'slow-tests-checkout',
    doc: 'features/slow-tests',
    title: 'E2E Checkout › Performance',
    shows: 'Duration trends with their markers, the slowest tests, and the timeouts worth tightening.',
    route: '/projects/1?tab=performance',
    expect: { project: { id: 1, name: 'e2e-checkout' } },
  },
  {
    id: 'setup-time-timeline',
    doc: 'features/setup-teardown-time',
    title: 'E2E Checkout › a run’s Timeline tab',
    shows: 'The Run row above the workers: the global setup and its named steps, the tests, the global teardown.',
    route: `/test-runs/${DEMO_RUNS.checkoutFailing}?tab=timeline`,
    expect: { run: { id: DEMO_RUNS.checkoutFailing, project: 'e2e-checkout' } },
  },
  {
    id: 'locator-healing-strict-mode',
    doc: 'features/locator-healing',
    title: 'UI Components › Button primary variant renders correctly',
    shows: 'A strict-mode violation: the locator matched several buttons, and the ranked replacements match one.',
    route: `/test-run-cases/${DEMO_EXECUTIONS.buttonStrictMode}`,
    expect: { execution: { id: DEMO_EXECUTIONS.buttonStrictMode, title: 'Button primary variant renders correctly' } },
  },
  {
    id: 'test-ended-at-stop',
    doc: 'features/end-the-test',
    title: 'E2E Checkout › a cart test ended at its breakpoint',
    shows:
      'A run started from the editor stopped the test at its breakpoint and ended it there with End the test: Playwright skipped it, and its execution reads Ended at a stop.',
    route: `/test-run-cases/${DEMO_EXECUTIONS.cartRemoveSkipped}`,
    expect: { execution: { id: DEMO_EXECUTIONS.cartRemoveSkipped, title: 'should remove item from cart' } },
  },
  {
    id: 'failure-inbox-home',
    doc: 'features/failure-inbox',
    title: 'Home › the failure inbox',
    shows:
      'The open failure clusters of every project, waiting for triage, one of them assigned to you; a snoozed one stays out until it fails again.',
    route: '/',
    expect: {},
  },
  {
    id: 'run-video-checkout',
    doc: 'features/run-video',
    title: 'E2E Checkout › the videos of its latest run',
    shows:
      'The Video tab of the latest checkout run, which failed: the Pay timeout’s recording, and two short passing tests’ on their own worker lanes.',
    route: `/test-runs/${DEMO_RUNS.checkoutLatest}?tab=video`,
    expect: { run: { id: DEMO_RUNS.checkoutLatest, project: 'e2e-checkout' } },
  },
  {
    id: 'run-environment-shards',
    doc: 'features/run-environment',
    title: 'Web Dashboard › a run on two shards in two time zones',
    shows:
      'The run’s environment names the runner of each shard: the second ran in America/New_York, which the run marks as differing between shards.',
    route: `/test-runs/${DEMO_RUNS.dashboardCoverageRestart}`,
    expect: { run: { id: DEMO_RUNS.dashboardCoverageRestart, project: 'web-dashboard' } },
  },
  {
    id: 'run-environment-ci-time-zone',
    doc: 'features/run-environment',
    title: 'Mobile Safari › Pull to refresh triggers reload',
    shows:
      'Its failures all ran on CI’s runner in UTC, and 25 repeats on the developer’s laptop in Paris passed: the runner’s time zone is a suspect, and Use CI’s time zone beside it opens the run variables with TZ=UTC filled in.',
    route: `/test-cases/${DEMO_TESTS.pullToRefresh}?tab=flakiness`,
    expect: { testCase: { id: DEMO_TESTS.pullToRefresh, title: 'Pull to refresh triggers reload' } },
  },
  {
    id: 'branches-checkout',
    doc: 'features/branches',
    title: 'E2E Checkout › runs on main, and on its other branches',
    shows:
      'The filters read main, the default branch. Pick another to see the runs of the two pull request branches, or fix/cart-total with Include partial runs for the editor’s runs of a few tests.',
    route: '/projects/1?tab=runs',
    expect: { project: { id: 1, name: 'e2e-checkout' } },
  },
  {
    id: 'deployed-environments-checkout',
    doc: 'features/deployed-environments',
    title: 'E2E Checkout › the deploys of Staging',
    shows:
      'Staging, the environment its CI runs test, with the deploys its pipeline posted and the commit each shipped.',
    route: '/projects/1?tab=settings&section=environments',
    expect: { project: { id: 1, name: 'e2e-checkout' } },
  },
  {
    id: 'environments-checkout',
    doc: 'features/environments',
    title: 'E2E Checkout › its environments',
    shows:
      'Local, Integration, Staging and Production as the project declares them, and preview, discovered from a run’s label.',
    route: '/projects/1?tab=settings&section=environments',
    expect: { project: { id: 1, name: 'e2e-checkout' } },
  },
  {
    id: 'test-selection-smoke',
    doc: 'features/test-selection',
    title: 'E2E Checkout › the Smoke tests selection',
    shows: 'Smoke tests, a selection saved for the project, with the tests it matches today.',
    route: '/projects/1/selections',
    expect: { project: { id: 1, name: 'e2e-checkout' } },
  },
  {
    id: 'dashboard-checkout-team',
    doc: 'features/dashboards',
    title: 'Analytics › the Checkout team dashboard',
    shows: 'A saved dashboard shared with every signed-in user, its widgets scoped to the checkout.',
    route: '/analytics/d/1',
    expect: {},
  },
  {
    id: 'quality-reports-list',
    doc: 'features/quality-reports',
    title: 'Quality reports › the weekly schedule and its snapshots',
    shows:
      'The weekly engineering report, mailed to the account email and the QA team, and three snapshots: the last weekly one, an executive report and E2E Checkout’s own.',
    route: '/reports',
    expect: {},
  },
  {
    id: 'timeline-markers-checkout',
    doc: 'features/timeline-markers',
    title: 'E2E Checkout › markers on the runs chart',
    shows:
      'Staging deploys, the releases, a runner image change and the environment incident, on the chart of its runs.',
    route: '/projects/1?tab=runs',
    expect: { project: { id: 1, name: 'e2e-checkout' } },
  },
  {
    id: 'bug-reports-checkout',
    doc: 'features/bug-reports',
    title: 'E2E Checkout › its bug reports',
    shows: 'Two bug reports recorded with Piwi Picker: one still open, and one fixed without a regression test.',
    route: '/projects/1/bug-reports',
    expect: { project: { id: 1, name: 'e2e-checkout' } },
  },
  {
    id: 'ci-rerun-answered',
    doc: 'features/ci-rerun',
    title: 'UI Components › a re-run in CI that passed',
    shows:
      'The cluster’s last re-run in CI: started two hours after its fix landed, answered by a one-test run that passed.',
    route: `/failure-clusters/${DEMO_CLUSTERS['button-strict-mode']}`,
    expect: { cluster: { id: DEMO_CLUSTERS['button-strict-mode'], story: 'button-strict-mode' } },
  },
  {
    id: 'test-management-checkout',
    doc: 'features/test-management',
    title: 'E2E Checkout › bound to Zephyr Scale',
    shows: 'The project bound to the demo’s Zephyr Scale connection in dry run, with the cases of its catalog.',
    route: '/projects/1?tab=settings&section=test-management',
    expect: { project: { id: 1, name: 'e2e-checkout' } },
  },
  {
    id: 'locator-usage-checkout',
    doc: 'features/locator-usage',
    title: 'E2E Checkout › the locators its tests use',
    shows: 'Every locator the checkout’s tests use on main, each with the tests and the call sites that use it.',
    route: '/projects/1/locators',
    expect: { project: { id: 1, name: 'e2e-checkout' } },
  },
  {
    id: 'notifications-channels',
    doc: 'features/notifications',
    title: 'Settings › notification channels and subscriptions',
    shows:
      'A Slack channel and the QA team’s mailbox, subscribed to E2E Checkout’s failures on main, a morning digest of every project’s new clusters, and Web Dashboard’s flakiness.',
    route: '/settings/notifications',
    expect: {},
  },
  {
    id: 'share-links-cluster',
    doc: 'features/share-links',
    title: 'E2E Checkout › a shared investigation',
    shows:
      'Share lists the 30-day link the QA lead made for this cluster, opened six times, and the link with no expiry it replaced, revoked.',
    route: `/failure-clusters/${DEMO_CLUSTERS['checkout-email-renamed']}`,
    expect: { cluster: { id: DEMO_CLUSTERS['checkout-email-renamed'], story: 'checkout-email-renamed' } },
  },
  {
    id: 'auto-heal-open-pr',
    doc: 'features/auto-heal',
    title: 'E2E Checkout › a broken locator with its heal pull request',
    shows:
      'The locator healing card proposes the email field by its new name and links the auto-heal pull request already open for this call site.',
    route: `/test-run-cases/${DEMO_EXECUTIONS.applePayEmailRenamed}`,
    expect: {
      execution: { id: DEMO_EXECUTIONS.applePayEmailRenamed, title: 'should complete checkout with Apple Pay' },
    },
  },
  {
    id: 'merge-gate-outcomes',
    doc: 'features/merge-gate',
    title: 'Analytics › what the merge gate caught',
    shows:
      'Hand-back outcomes: the gate failed two pull request runs, one pull request was merged anyway, and the failure it caught came back on main.',
    route: '/analytics',
    expect: {},
  },
  {
    id: 'uncovered-change-order-notes',
    doc: 'features/uncovered-changes',
    title: 'E2E Checkout › a pull request’s change no test reached',
    shows:
      'Pull request #418 changed src/api/orders.post.ts and no test reached it; its change to src/api/cart.ts was reached by its second run.',
    route: '/projects/1?tab=gaps&gapPr=418',
    expect: { project: { id: 1, name: 'e2e-checkout' }, gaps: { detectors: ['changed-unreached'] } },
  },
  {
    id: 'test-functions-checkout',
    doc: 'features/test-functions',
    title: 'E2E Checkout › its payment helper',
    shows:
      'fillPaymentDetails, found by a scan of the spec helpers, with the four steps a recorded test is matched against.',
    route: '/projects/1/test-functions',
    expect: { project: { id: 1, name: 'e2e-checkout' } },
  },
  {
    id: 'reuse-forecast-dashboard',
    doc: 'features/reuse-forecast',
    title: 'Web Dashboard › its pass reuse forecast',
    shows:
      'The test time its recent runs spent re-running code an earlier pass had run unchanged, on main and on its other branches.',
    route: '/projects/5/selections',
    expect: { project: { id: 5, name: 'web-dashboard' } },
  },
  {
    id: 'reuse-forecast-checkout',
    doc: 'features/reuse-forecast',
    title: 'E2E Checkout › its pass reuse forecast',
    shows:
      'The flaky discount test retried on code an earlier pass had run unchanged, and the Pay button timeouts failed on it.',
    route: '/projects/1/selections',
    expect: { project: { id: 1, name: 'e2e-checkout' } },
  },
  {
    id: 'trace-view-pay-timeout',
    doc: 'features/trace-view',
    title: 'E2E Checkout › the trace of a Pay button timeout',
    shows:
      'The trace of the latest failure of cluster 1: each action, the page at that moment, and the click that timed out.',
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}/trace`,
    expect: {
      execution: { id: DEMO_EXECUTIONS.payTimeoutLatest, title: 'should complete checkout with credit card' },
    },
  },
  {
    id: 'analytics-overview',
    doc: 'features/analytics',
    title: 'Analytics › every project over 30 days',
    shows: 'Pass rate, flakiness, failure clusters and hand-back outcomes across the five demo projects.',
    route: '/analytics',
    expect: {},
  },
  {
    id: 'audit-log-settings',
    doc: 'operate/audit-log',
    title: 'Settings › the audit log',
    shows:
      'Who did what on the instance: sign-ins, the people and groups created, the roles changed, a credential and an API key saved.',
    route: '/settings/audit-log',
    expect: {},
  },
  {
    id: 'project-access-users',
    doc: 'operate/project-access',
    title: 'Settings › people and their roles',
    shows: 'The demo’s people, the groups they belong to and the role each holds, on every project or on one.',
    route: '/settings/users',
    expect: {},
  },
  {
    id: 'api-keys-settings',
    doc: 'operate/api-keys',
    title: 'Settings › Account › API keys',
    shows: 'The key the desktop app on a laptop connects with: what it may do, and when it was last used.',
    route: '/settings/account',
    expect: {},
  },
  {
    id: 'capabilities-settings',
    doc: 'operate/capabilities',
    title: 'Settings › the capabilities in use',
    shows:
      'What the instance has switched on, detected from its data: each optional capability, and how to turn on one that is off.',
    route: '/settings/capabilities',
    expect: {},
  },
  {
    id: 'fix-plan-pay-timeout',
    doc: 'features/fix-plans',
    title: 'E2E Checkout › the next step on the Pay button timeout',
    shows: 'The cluster’s Next line, and More ways to fix, whose plan copies as Markdown for a ticket.',
    route: `/failure-clusters/${DEMO_CLUSTERS['checkout-pay-timeout']}`,
    expect: { cluster: { id: DEMO_CLUSTERS['checkout-pay-timeout'], story: 'checkout-pay-timeout' } },
  },
  {
    id: 'ci-actions-api',
    doc: 'features/ci-actions',
    title: 'API Integration › its CI actions',
    shows:
      'Its four CI actions, from Re-run failed tests to Nightly · in your name: what each starts in CI and what it sends.',
    route: '/projects/2?tab=settings&section=ci',
    expect: { project: { id: 2, name: 'api-integration' } },
  },
  {
    id: 'run-variables-api',
    doc: 'features/run-variables',
    title: 'API Integration › its run variables',
    shows: 'TENANT=acme, set on every run Piwi starts for the project and in every command it gives to copy.',
    route: '/projects/2?tab=settings&section=run-variables',
    expect: { project: { id: 2, name: 'api-integration' } },
  },
  {
    id: 'run-variables-ci-time-zone',
    doc: 'features/run-variables',
    title: 'Mobile Safari › CI’s time zone, offered as a run variable',
    shows:
      'Pull to refresh fails on CI’s runner in UTC and passes on a laptop in Paris: Use CI’s time zone beside the suspect explains TZ and opens the project’s run variables with TZ=UTC filled in, saved only when you save.',
    route: `/test-cases/${DEMO_TESTS.pullToRefresh}?tab=flakiness`,
    expect: { testCase: { id: DEMO_TESTS.pullToRefresh, title: 'Pull to refresh triggers reload' } },
  },
  {
    id: 'backend-logs-login-500',
    doc: 'guide/backend-logs',
    title: 'API Integration › the login that answered 500',
    shows: 'The Network tab of the failing login test: the request that failed, with the server’s logs for it.',
    route: `/test-run-cases/${DEMO_EXECUTIONS.apiLogin500}?evidence=network`,
    expect: {
      execution: { id: DEMO_EXECUTIONS.apiLogin500, title: 'POST /auth/login returns 200 with valid credentials' },
    },
  },
  {
    id: 'import-runs-checkout',
    doc: 'guide/importing-runs',
    title: 'E2E Checkout › import past runs',
    shows: 'Drop Playwright blob reports to backfill runs: the demo reads them in the browser and stores the runs.',
    route: '/projects/1/import',
    expect: { project: { id: 1, name: 'e2e-checkout' } },
  },
  {
    id: 'storage-settings',
    doc: 'operate/storage',
    title: 'Settings › Storage',
    shows:
      'What the runs’ files take, by kind and by project, and the cleanup of old runs, which never deletes a kept run.',
    route: '/settings/storage',
    expect: {},
  },
  {
    id: 'trace-locators-textbox',
    doc: 'features/trace-locators',
    title: 'E2E Checkout › a locator on the Pay timeout’s page',
    shows:
      "The Locator tab of the Pay timeout’s trace: getByRole('textbox') outlines the checkout page’s four fields, with the first one’s accessibility snapshot.",
    route: `/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}/trace?tab=locator&locator=${encodeURIComponent("getByRole('textbox')")}`,
    expect: {
      execution: { id: DEMO_EXECUTIONS.payTimeoutLatest, title: 'should complete checkout with credit card' },
    },
  },
  {
    id: 'local-trace-file',
    doc: 'features/local-traces',
    title: 'Open a trace file',
    shows: 'Drop a trace.zip from your machine, or choose it: your browser reads it, and nothing is uploaded.',
    route: '/trace',
    expect: {},
  },
];

/** The examples a docs page renders, in registry order. */
export function demoExamplesFor(doc) {
  return DEMO_EXAMPLES.filter((example) => example.doc === doc);
}

/**
 * Why a feature of the catalog (`shared/piwi-features.ts`) has no demo example: what it needs that the demo, a
 * browser page with no server, cannot hold. Every feature has an example or a reason here, by its docs page or by a
 * need of its catalog entry (`tests/unit/demo-examples-catalog.test.ts`).
 */
export const NO_DEMO_EXAMPLE_NEEDS = {
  editor: 'It runs in an editor extension, which the demo has none of.',
  extension: 'It runs in the browser extension, which the demo has none of.',
  desktop: 'It runs in the desktop app, which the demo has none of.',
};

/** The reason of a feature the demo shows only while one of its simulated runs plays. */
const SIMULATED_RUN =
  'The demo plays it in a simulated run, which its Simulate a test run button starts; no link opens one.';

export const NO_DEMO_EXAMPLE = {
  'features/ui-overview': 'It describes every page; each feature’s own example opens one.',
  'features/guides': 'A guide opens on the page it explains: the demo’s guided tour shows them.',
  'features/offline-export': 'An export is a file the browser downloads, not a page of the demo.',
  'features/assistant': 'It answers in a panel any page opens; the demo’s prepared questions are its examples.',
  'features/watch-a-run': SIMULATED_RUN,
  'features/live-view': SIMULATED_RUN,
  'features/live-view-availability': SIMULATED_RUN,
  'features/watch-all': SIMULATED_RUN,
  'features/live-view-layers': SIMULATED_RUN,
  'features/live-inspect': SIMULATED_RUN,
  'features/hold-ci-failure': SIMULATED_RUN,
  'features/pause-ci-test': SIMULATED_RUN,
  'features/share-live': 'It shares a local run while it reports, which needs a server.',
  'features/stuck-tests': SIMULATED_RUN,
  'features/leak-history': 'The history of a leak is shown on the leaky run, which the resource-leaks example opens.',
  'features/preflight': 'It checks the locators of a test before it runs, from the command line.',
  'features/pr-feedback': 'It posts to pull requests on a source-control host, which the demo has no access to.',
  'features/run-issues':
    'Creating an issue needs a connected tracker; the issue-tracking examples show the linked ones.',
  'features/issue-automation': 'It files issues in a connected tracker as runs finish, which needs a server.',
  'features/change-impact': 'It reads a diff the reader gives on the command line or through the API.',
  'features/css-coverage': 'No demo run recorded CSS coverage.',
  'features/write-run-fix': 'It runs tests on the reader’s machine, from an editor or the command line.',
  'features/watch-running-test': 'It watches a test running on the reader’s machine.',
  'features/ai-steps': 'An AI step resolves a page while the test runs, with a configured model.',
  'features/terminal-runs': 'It joins a run started from a terminal on the reader’s machine.',
  'features/ide-integration': 'It opens a file in the reader’s editor.',
  'features/run-on-my-machine': 'It starts a run on the reader’s machine through the desktop app.',
  'features/piwi-runner': 'Piwi Runner runs on a machine of the team, connected to its instance.',
  'features/connected-apps': 'An app connects from its own window on a machine, signed in to a real instance.',
  'features/mcp': 'An MCP client connects to a server; the demo has none to connect to.',
  'features/agent-skills': 'Skills are files a coding agent installs from the repository.',
  'features/agent-run-control': 'An agent controls a run in progress through a server.',
  'features/command-line': 'The command line talks to a server of the reader’s.',
  'operate/authentication': 'The demo switches between personas instead of signing in.',
  'operate/two-factor-sign-in': 'The demo signs no one in.',
  'operate/localization': 'Localization follows the reader’s browser and the instance’s settings.',
  'operate/backup-restore': 'A backup is taken of a server’s database.',
  'operate/metrics': 'Metrics are pulled from a server by Prometheus or Grafana.',
  'operate/tracing': 'Traces are sent by a server to an OpenTelemetry collector.',
};

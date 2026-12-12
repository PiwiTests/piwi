/**
 * The seeded ids that something outside the seed opens: the docs examples
 * (`demo-examples.mjs`), the guide anchors' samples (`shared/guide-anchors/`),
 * the guided tour (`app/utils/demo-tour/`), the assistant's prepared questions,
 * the screenshot scenes, the page budgets and the demo runtime check. Each id is
 * named for what it shows, and every route that opens it reads it from here, so a
 * seed change that moves an id is fixed in this file alone.
 *
 * The values are the ids `scripts/generate-demo-seed.mjs` writes. Every docs
 * example and guide anchor states what its id must show (`expect`), and
 * `tests/unit/demo-seed-consistency.test.ts` checks it against the seed, naming
 * the entry whose id no longer fits.
 *
 * Project ids are not here: the generator creates the five projects in a fixed
 * order, and routes write them as they are (`/projects/1`).
 *
 * Plain ESM so the generator's world (plain Node), the scripts, the app and the
 * docs site read the same file.
 */

/** Runs, by what their page shows. */
export const DEMO_RUNS = Object.freeze({
  /** The latest run of e2e-checkout: failed, with a video. */
  checkoutLatest: 112,
  /** A failed run of e2e-checkout: failures grouped by cluster, the commits it brought, its timeline. */
  checkoutFailing: 99,
  /** A failed run of e2e-checkout whose Changes tab shows the Apple Pay failure as new, and the commits landed since. */
  checkoutChanges: 70,
  /** An interrupted run of e2e-checkout, with errors Playwright reported outside its tests. */
  checkoutInterrupted: 88,
  /** A run of e2e-checkout whose tests lost tags past the limit. */
  checkoutTagsCut: 85,
  /** The run of e2e-checkout flagged as an environment incident. */
  checkoutIncident: 62,
  /** A failed run of api-integration, the one the run dialog re-runs. */
  apiFailing: 44,
  /** A failed run of api-integration: the login answering 500 and the order status update. */
  apiLoginAndOrders: 63,
  /** The latest run of web-dashboard: a resource report that names leaks. */
  dashboardLeaks: 111,
  /** A failed run of web-dashboard whose Changes tab shows the users table failure as new. */
  dashboardChanges: 75,
  /** A run of web-dashboard whose server coverage lost part of the run to a backend restart. */
  dashboardCoverageRestart: 75,
  /** A failed run of ui-components, where the modal never opens. */
  componentsModalFailing: 87,
  /** The last green run of ui-components before `componentsModalFailing`: where its suspect lines' range starts. */
  componentsModalBaseline: 29,
  /** The last green run of web-dashboard before the users story's covered run: where its suspect lines' range starts. */
  dashboardUsersBaseline: 56,
  /** A failed run of mobile-safari: the tab bar, the back gesture, the keyboard and the date picker. */
  mobileFailing: 102,
  /** An interrupted run of web-dashboard that reached its max failures, leaving tests that did not run. */
  dashboardMaxFailures: 69,
  /** A passing run of web-dashboard. */
  dashboardPassing: 5,
  /** The editor run of e2e-checkout cancelled at its first breakpoint, which `editorPaused` continues. */
  editorCancelled: 105,
  /** The editor run of e2e-checkout whose one test stood paused at two breakpoints. */
  editorPaused: 106,
  /** A run of web-dashboard whose pass reuse plan skipped every test. */
  dashboardAllReused: 108,
  /** An earlier run of an e2e-checkout pull request: its PR, the branch it targets, and a newer run on its branch. */
  checkoutPullRequest: 97,
});

/** Executions (`test_runs_cases` rows), by what their page shows. */
export const DEMO_EXECUTIONS = Object.freeze({
  /** The latest failure of the checkout Pay timeout, in the latest run, with the story's screenshot, trace and video. */
  payTimeoutLatest: 2221,
  /** A failure of the checkout Pay timeout in an earlier run: a new regression its test failed again after. */
  payTimeoutEarlier: 1796,
  /** A failure first seen in the latest checkout run, whose cluster opened there. */
  cartNewFailure: 2226,
  /** A test that did not run, in the latest checkout run. */
  cartDidNotRun: 2227,
  /** A passing execution, in the latest checkout run. */
  addressPassing: 2232,
  /** The checkout Pay timeout in `DEMO_RUNS.checkoutFailing`. */
  payTimeoutFailingRun: 2051,
  /** "should apply discount code" passing on retry, a flake the Flake Lab reproduced. */
  discountPassedOnRetry: 2047,
  /** The Apple Pay failure of the renamed email field. */
  applePayEmailRenamed: 2223,
  /** A passing checkout with its locators. */
  creditCardPassing: 932,
  /** A passing cart test with its screenshot. */
  cartTotalPassing: 941,
  /** The api-integration login answering 500. */
  apiLogin500: 1328,
  /** The api-integration order status update failure. */
  apiOrderStatus: 1337,
  /** GET /auth/me failing behind the api-integration login answering 500. */
  apiAuthMe: 1622,
  /** The ui-components modal that never opens, with suspect lines. */
  modalNeverOpens: 1826,
  /** A ui-components modal failure on a CSS locator no element of the page relates to. */
  modalCssLocator: 1827,
  /** The ui-components strict mode violation on the primary button. */
  buttonStrictMode: 1724,
  /** The mobile-safari back gesture timing out on its page load. */
  mobileBackGesture: 1735,
  /** The mobile-safari keyboard failure, which leads with a medium clue. */
  mobileKeyboard: 2092,
  /** The mobile-safari date picker failure. */
  mobileDatePicker: 2093,
  /** The web-dashboard CSV export failure. */
  dashboardCsvExport: 982,
  /** A passing web-dashboard sign-in, with its source. */
  ssoPassing: 1359,
  /** The web-dashboard users table showing the wrong page size, with server coverage. */
  usersTablePageSize: 1576,
  /** "invites a user by email" passing in the same run, with server coverage by line. */
  inviteUserPassing: 1577,
  /** "toggles dark mode" that did not run: the run hit its max failures. */
  darkModeDidNotRun: 1469,
  /** "toggles dark mode" passing on retry. */
  darkModePassedOnRetry: 2104,
  /** The failed attempt of "toggles dark mode", with its source. */
  darkModeFailedAttempt: 2125,
  /** The test of `DEMO_RUNS.editorPaused`, paused at two breakpoints, then failed. */
  editorPausedCartTotal: 2141,
  /** "should remove item from cart" skipped. */
  cartRemoveSkipped: 2142,
});

/** Failure clusters, by the key of their story in `failure-stories.mjs`. */
export const DEMO_CLUSTERS = Object.freeze({
  'checkout-pay-timeout': 1,
  'checkout-email-renamed': 2,
  'auth-login-500': 3,
  'orders-status-transition': 4,
  'modal-never-opens': 5,
  'button-strict-mode': 6,
  'mobile-goto-timeout': 7,
  'mobile-webkit-crash': 8,
  'dark-mode-export-hidden': 9,
  'users-table-page-size': 10,
  'mobile-delivery-date-relabeled': 11,
});

/** Test cases, by what their page shows. */
export const DEMO_TESTS = Object.freeze({
  /** "should complete checkout with credit card", the test of the checkout Pay timeout. */
  creditCard: 1,
  /** "should apply discount code", a flaky test the Flake Lab reproduced. */
  discountCode: 9,
  /** "Table pagination works correctly", a flaky test whose fix the Flake Lab verified. */
  tablePagination: 35,
  /** "Pull to refresh triggers reload", a flaky test that fails on CI's runner in UTC and passes on a laptop in Paris. */
  pullToRefresh: 40,
  /** "updates the organization name", which "toggles dark mode" depends on. */
  updatesOrganizationName: 51,
  /** "toggles dark mode", an order-dependent flake whose path varies between runs. */
  darkMode: 53,
});

/** Bug reports. */
export const DEMO_BUG_REPORTS = Object.freeze({
  /** The open bug report of e2e-checkout. */
  checkoutOpen: 1,
});

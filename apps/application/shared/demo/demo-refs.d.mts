/**
 * Type declarations for the named seeded ids.
 * See `demo-refs.mjs` for what each one shows.
 */

export declare const DEMO_RUNS: Readonly<{
  checkoutLatest: number;
  checkoutFailing: number;
  checkoutChanges: number;
  checkoutInterrupted: number;
  checkoutTagsCut: number;
  checkoutPullRequest: number;
  checkoutIncident: number;
  apiFailing: number;
  apiLoginAndOrders: number;
  componentsModalFailing: number;
  componentsModalBaseline: number;
  dashboardUsersBaseline: number;
  mobileFailing: number;
  dashboardMaxFailures: number;
  dashboardPassing: number;
  dashboardLeaks: number;
  dashboardChanges: number;
  dashboardCoverageRestart: number;
  editorCancelled: number;
  editorPaused: number;
  dashboardAllReused: number;
}>;

export declare const DEMO_EXECUTIONS: Readonly<{
  payTimeoutLatest: number;
  payTimeoutEarlier: number;
  cartNewFailure: number;
  cartDidNotRun: number;
  addressPassing: number;
  payTimeoutFailingRun: number;
  discountPassedOnRetry: number;
  applePayEmailRenamed: number;
  creditCardPassing: number;
  cartTotalPassing: number;
  apiLogin500: number;
  apiOrderStatus: number;
  apiAuthMe: number;
  modalNeverOpens: number;
  modalCssLocator: number;
  buttonStrictMode: number;
  mobileBackGesture: number;
  mobileKeyboard: number;
  mobileDatePicker: number;
  dashboardCsvExport: number;
  ssoPassing: number;
  usersTablePageSize: number;
  inviteUserPassing: number;
  darkModeDidNotRun: number;
  darkModePassedOnRetry: number;
  darkModeFailedAttempt: number;
  editorPausedCartTotal: number;
  cartRemoveSkipped: number;
}>;

export declare const DEMO_CLUSTERS: Readonly<{
  'checkout-pay-timeout': number;
  'checkout-email-renamed': number;
  'auth-login-500': number;
  'orders-status-transition': number;
  'modal-never-opens': number;
  'button-strict-mode': number;
  'mobile-goto-timeout': number;
  'mobile-webkit-crash': number;
  'dark-mode-export-hidden': number;
  'users-table-page-size': number;
  'mobile-delivery-date-relabeled': number;
}>;

export declare const DEMO_TESTS: Readonly<{
  creditCard: number;
  discountCode: number;
  tablePagination: number;
  pullToRefresh: number;
  updatesOrganizationName: number;
  darkMode: number;
}>;

export declare const DEMO_BUG_REPORTS: Readonly<{
  checkoutOpen: number;
}>;

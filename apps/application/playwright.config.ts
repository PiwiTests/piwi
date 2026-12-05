import { defineConfig, devices, type ReporterDescription } from '@playwright/test';
import PiwiDashboardReporter from '@piwitests/reporter';
const { wrapConfig } = PiwiDashboardReporter;
import { join } from 'path';
import { DEV_SERVER_PORT } from './shared/dev-server-port.mjs';
import { resolveE2ETarget, targetAuthHeaders } from './tests/desktop-target';

// Where the suite runs: the Playwright-managed server by default, or the Piwi
// desktop app already running on this machine when PIWI_DESKTOP_E2E is set. In
// desktop mode we adopt its loopback URL + access token, inject the token on
// every request, and start no server of our own (see tests/desktop-target.ts).
const e2eTarget = resolveE2ETarget();
// Bridge the resolved base URL to specs that read PIWI_BASE_URL directly.
if (e2eTarget.desktop) process.env.PIWI_BASE_URL = e2eTarget.baseUrl;

// CI runs every test server from the production output built once by the
// workflow; locally each server compiles on demand.
const useBuiltServer = !!process.env.CI;
const serverCommand = useBuiltServer ? 'node .output/server/index.mjs' : 'npm run app:dev';

/** The run origins the desktop app's shell stamps on a run it starts (`PIWI_ORIGIN`). */
const DESKTOP_SHELL_ORIGINS = new Set(['desktop', 'reproduce', 'bisect']);

/** An already-installed Chromium to use instead of the revision Playwright pins. */
const chromiumExecutable = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?.trim() || '';
const chromiumLaunch = chromiumExecutable ? { launchOptions: { executablePath: chromiumExecutable } } : {};

/** The auth-enabled server on port 3099 runs in CI, outside desktop mode. */
const authServer = !!process.env.CI && !e2eTarget.desktop;

// Stored third-party secrets (AI keys, webhook secrets) refuse to persist under
// the built-in default encryption key. Give every test server a real one — it is
// merged into each webServer via the inherited process.env — so the settings and
// channel flows the suite exercises can save.
process.env.PIWI_SECRET_KEY ||= 'test-encryption-secret-key-not-for-production';

// The mock Jira and AI servers the suite starts listen on the loopback address, which an address set in Settings
// reaches only when the operator allows it.
process.env.PIWI_PRIVATE_HOSTS ||= '127.0.0.1,localhost';

// Share links are off by default; the suite exercises minting and the public
// share route, so every test server opts in (inherited via process.env).
process.env.PIWI_SHARE_LINKS_ENABLED = 'true';

// The operator routes answer 404 without a token; the suite calls them with this one.
process.env.PIWI_OPERATOR_TOKEN ||= 'test-operator-token-not-for-production-0123456789';

// `PIWI_AUTH_*` is resolved into `runtimeConfig` when the Nuxt config is
// evaluated, which for a production build is build time. Nitro maps the
// `NUXT_`-prefixed forms onto the same keys at startup, so auth-enabled servers
// set both and work either way.
function authServerEnv(secret: string) {
  return {
    PIWI_AUTH_ENABLED: 'true',
    PIWI_AUTH_SECRET: secret,
    NUXT_AUTH_ENABLED: 'true',
    NUXT_AUTH_SECRET: secret,
    NUXT_PUBLIC_AUTH_ENABLED: 'true',
  };
}

// CI shards the suite across jobs, where a per-shard HTML report is not useful.
// Each shard emits a blob instead, which `npx playwright merge-reports` turns
// into a single report from the artifacts a failed run uploads.
// With E2E_SHARD_TIMINGS, Piwi's reporter balances the shards from that timings file, strict, and writes each shard's
// record to piwi-shards/; it reports to no dashboard.
const shardTimings = process.env.E2E_SHARD_TIMINGS;
const reporters: ReporterDescription[] = process.env.CI
  ? [
      ['list'],
      ['blob', { outputDir: 'blob-report' }],
      ...(shardTimings
        ? [['@piwitests/reporter', { enabled: false, balanceShards: 'strict', shardTimings }] as ReporterDescription]
        : []),
    ]
  : [
      ['list'],
      ['html', { outputFolder: 'playwright-report' }],
      ['monocart-reporter', { name: 'Piwi Dashboard Tests', outputFile: 'monocart-report/index.html' }],
      ['blob', { outputDir: 'blob-report' }],
    ];

const baseConfig = defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.ts',
  // `tests/live/` talks to a real LLM and has its own config + npm script; a
  // normal run must never spend tokens.
  testIgnore: '**/live/**',

  /* Run tests in files in parallel */
  fullyParallel: true,

  /* Fail the build on CI if you accidentally left test.only in the source code. */
  forbidOnly: !!process.env.CI,

  /* Retry on CI only */
  retries: process.env.CI ? 2 : 0,

  // Bail out of a hopelessly broken shard instead of burning the job timeout,
  // but keep the budget well clear of the retries: the counter tracks failed
  // *attempts*, so one test that fails all three of its tries already spends
  // three, and a flaky test that passes on retry still spends one. Reaching the
  // cap also tears down the workers mid-flight, which reports whatever tests
  // were still running as "Target page, context or browser has been closed" —
  // a tight cap turns two flakes into a red shard full of phantom failures.
  maxFailures: process.env.CI ? 12 : 0,

  // Sharding is where CI gets its parallelism now, so each shard can afford one
  // browser fewer: three workers plus the three app servers oversubscribe a
  // four-core runner, and the browsers are the ones that die under it.
  workers: process.env.CI ? 2 : 3,

  globalSetup: './tests/globalSetup',
  globalTeardown: './tests/globalTeardown',

  /* Reporter to use. See https://playwright.dev/docs/test-reporters */
  reporter: reporters,

  /* Shared settings for all the projects below. See https://playwright.dev/docs/api/class-testoptions. */
  use: {
    /* Base URL to use in actions like `await page.goto('/')`. */
    baseURL: e2eTarget.baseUrl,

    // Present the desktop access token on every request the browser context and
    // the `request` fixture make, so the loopback guard lets them through. Empty
    // (and so a no-op) when not targeting the desktop.
    extraHTTPHeaders: targetAuthHeaders(e2eTarget),

    /* Trace on failure. A local run records per-action DOM, ARIA and screenshot snapshots, so the
       evidence timeline can show the page at each step. CI keeps the DOM snapshots for the merged
       HTML report and records no ARIA or screenshot snapshots and no screencast.
       See https://playwright.dev/docs/trace-viewer */
    trace: process.env.CI
      ? { mode: 'retain-on-failure', screenshots: false }
      : { mode: 'retain-on-failure', snapshots: { dom: true, aria: true, screen: true } },

    /* Capture screenshot on first retry for failure diagnostics */
    screenshot: 'only-on-failure',
  },

  /* Configure projects for major browsers */
  projects: [
    // The first-admin form of the CI-only auth server (port 3099), in every shard before any spec: the specs on that
    // server sign in as the admin it creates, and the form needs the server's users table empty.
    ...(authServer
      ? [{ name: 'auth-setup', testMatch: /auth\.setup\.ts/, use: { ...devices['Desktop Chrome'], ...chromiumLaunch } }]
      : []),
    {
      name: 'chromium',
      dependencies: authServer ? ['auth-setup'] : [],
      use: {
        ...devices['Desktop Chrome'],
        // Sandboxes and dev containers often ship a Chromium that does not match
        // the revision this Playwright pins, which makes every browser spec
        // unrunnable for a reason unrelated to the change under test. Pointing
        // PLAYWRIGHT_CHROMIUM_EXECUTABLE at the browser that *is* installed runs
        // the suite instead of skipping it. Unset everywhere else, so CI and
        // local machines keep using the pinned download.
        ...chromiumLaunch,
      },
    },
    /*
    ,
    {
      name: 'firefox',
      use: { ...devices['Desktop Firefox'] }
    }
    */
  ],

  /* Run your local dev server before starting the tests. In desktop mode the app
     is already running (we adopt it), so Playwright starts no server of its own. */
  webServer: e2eTarget.desktop
    ? undefined
    : [
        {
          command: serverCommand,
          url: `http://localhost:${DEV_SERVER_PORT}`,
          // The built server listens on 3000 unless told otherwise.
          env: { NITRO_PORT: String(DEV_SERVER_PORT) },
          reuseExistingServer: !process.env.CI,
          timeout: 60 * 1000,
        },
        // Auth-enabled server used by tests/auth.setup.ts and reporter-with-auth.spec.ts.
        // Only started in CI; the corresponding tests are skipped when CI is not set.
        ...(authServer
          ? [
              {
                command: serverCommand,
                url: 'http://localhost:3099/api/auth/me',
                env: {
                  ...authServerEnv('test-auth-secret-key-for-reporter-tests'),
                  PIWI_DATABASE_PATH: join(process.cwd(), '.test-temp', 'auth-test.db'),
                  PIWI_STORAGE_PATH: join(process.cwd(), '.test-temp', 'auth-test-storage'),
                  NITRO_PORT: '3099',
                  PIWI_BUILD_DIR: join(process.cwd(), '.test-temp', 'nuxt-build-auth'),
                  // reporter-with-auth.spec.ts checks who is told the instance's CI server.
                  PIWI_CI_SERVER_URL: 'https://jenkins.example.com/',
                  // Pin to isolated SQLite + local storage so the CI storage/db matrix
                  // (inherited via process.env) can't repoint this server's backend.
                  PIWI_DATABASE_URL: '',
                  PIWI_STORAGE_TYPE: 'local',
                },
                reuseExistingServer: false,
                timeout: 90 * 1000,
              },
              // Notifications server used by notifications.spec.ts.
              // Auth-enabled, no SMTP (channel test endpoint verifies SMTP-not-configured path).
              {
                command: serverCommand,
                url: 'http://localhost:3097/api/auth/me',
                env: {
                  ...authServerEnv('test-auth-secret-key-for-notifications-tests'),
                  PIWI_DATABASE_PATH: join(process.cwd(), '.test-temp', 'notif-test.db'),
                  PIWI_STORAGE_PATH: join(process.cwd(), '.test-temp', 'notif-test-storage'),
                  NITRO_PORT: '3097',
                  PIWI_BUILD_DIR: join(process.cwd(), '.test-temp', 'nuxt-build-notif'),
                  // Pin to isolated SQLite + local storage so the CI storage/db matrix
                  // (inherited via process.env) can't repoint this server's backend.
                  PIWI_DATABASE_URL: '',
                  PIWI_STORAGE_TYPE: 'local',
                },
                reuseExistingServer: false,
                timeout: 90 * 1000,
              },
              // Two-factor server used by two-factor.spec.ts: a two-factor requirement holds every administrator its
              // server signs in, so the spec has a server and a database of its own, and no other spec meets it.
              {
                command: serverCommand,
                url: 'http://localhost:3093/api/auth/me',
                env: {
                  ...authServerEnv('test-auth-secret-key-for-two-factor-tests'),
                  PIWI_DATABASE_PATH: join(process.cwd(), '.test-temp', 'two-factor-test.db'),
                  PIWI_STORAGE_PATH: join(process.cwd(), '.test-temp', 'two-factor-test-storage'),
                  NITRO_PORT: '3093',
                  PIWI_BUILD_DIR: join(process.cwd(), '.test-temp', 'nuxt-build-two-factor'),
                  // Pin to isolated SQLite + local storage so the CI storage/db matrix
                  // (inherited via process.env) can't repoint this server's backend.
                  PIWI_DATABASE_URL: '',
                  PIWI_STORAGE_TYPE: 'local',
                },
                reuseExistingServer: false,
                timeout: 90 * 1000,
              },
              // Operator notice server used by operator-notice.spec.ts: a notice shows on every page its server
              // renders, so the spec has a server and a database of its own, and no other spec meets its banner.
              {
                command: serverCommand,
                url: 'http://localhost:3095/api/health',
                env: {
                  PIWI_DATABASE_PATH: join(process.cwd(), '.test-temp', 'notice-test.db'),
                  PIWI_STORAGE_PATH: join(process.cwd(), '.test-temp', 'notice-test-storage'),
                  NITRO_PORT: '3095',
                  PIWI_BUILD_DIR: join(process.cwd(), '.test-temp', 'nuxt-build-notice'),
                  // Pin to isolated SQLite + local storage so the CI storage/db matrix
                  // (inherited via process.env) can't repoint this server's backend.
                  PIWI_DATABASE_URL: '',
                  PIWI_STORAGE_TYPE: 'local',
                },
                reuseExistingServer: false,
                timeout: 90 * 1000,
              },
            ]
          : []),
        // PostgreSQL-backed server used by postgresql.spec.ts.
        // Only started when PIWI_POSTGRES_TEST_URL is set; the corresponding tests are skipped otherwise.
        ...(process.env.PIWI_POSTGRES_TEST_URL
          ? [
              {
                command: serverCommand,
                url: 'http://localhost:3101',
                env: {
                  PIWI_DATABASE_URL: process.env.PIWI_POSTGRES_TEST_URL,
                  PIWI_STORAGE_PATH: join(process.cwd(), '.test-temp', 'pg-test-storage'),
                  NITRO_PORT: '3101',
                  // Keep this server on local storage regardless of the CI storage
                  // matrix; it exists to exercise the PostgreSQL backend in isolation.
                  PIWI_STORAGE_TYPE: 'local',
                },
                reuseExistingServer: false,
                timeout: 90 * 1000,
              },
            ]
          : []),
      ],
});

export default process.env.CI
  ? baseConfig
  : wrapConfig(baseConfig, {
      serverUrl: e2eTarget.baseUrl,
      // Stream this suite's own results to the desktop app too, authenticated
      // with its token. Left unset (and so no bearer) against the local server.
      ...(e2eTarget.token ? { apiKey: e2eTarget.token } : {}),
      // A run the desktop app started (the origins its shell stamps) reports to the app, whose run page and tray
      // follow it; any other run reports to the server under test. `PIWI_DESKTOP_APP` in the environment wins over
      // this, as it does for the app's own worktree jobs.
      ...(DESKTOP_SHELL_ORIGINS.has(process.env.PIWI_ORIGIN ?? '') ? { desktopApp: 'prefer' as const } : {}),
      projectName: 'Piwi Dashboard',
      projectDescription: 'The Piwi Dashboard project',
      streaming: true,
      uploadReport: false,
      uploadTraces: true,
      inspectOnFailure: false,
      pickLocatorOnFailure: false,
      // Off unless PIWI_CAPTURE_CODE_REACH=true; Nuxt's Vite root is app/.
      codeReachRoots: ['app'],
      verbose: true,
      reports: [{ type: 'html' }, { type: 'monocart' }, { type: 'blob', label: 'Blob Archive' }],
    });

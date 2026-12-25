#!/usr/bin/env node
/**
 * Generates public/demo/seed.sql – the SQLite seed file loaded by the
 * in-browser demo database.
 *
 * Run with:  node scripts/generate-demo-seed.mjs
 *
 * The script produces a self-contained SQL file with:
 *  1. CREATE TABLE statements (complete current schema)
 *  2. INSERT statements for realistic demo data
 *
 * All failure data derives from the story fixtures in
 * `shared/demo/failure-stories.mjs` — the same module the demo SCM history,
 * the run simulator and the consistency test consume — so every error string,
 * source snippet, line number, suspect commit and suggested-fix patch agrees
 * across the whole demo by construction. Fingerprints are computed with the
 * mirror of the real clustering algorithm (`shared/demo/demo-fingerprint.mjs`),
 * so live simulated failures join the seeded clusters.
 *
 * Generation is deterministic (seeded PRNG): re-running without changes
 * produces byte-identical SQL, keeping the demo staleness hash stable.
 *
 * It also writes public/demo/seed.version.json containing a SHA-256 hash of
 * the generated SQL content.  The Nuxt build reads this hash and exposes it
 * as runtime config so the demo SPA can detect stale IndexedDB data.
 */

import { writeFileSync, mkdirSync, readFileSync, statSync } from 'fs';
import { DatabaseSync } from 'node:sqlite';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { createHash } from 'crypto';

import {
  FAILURE_STORIES,
  DEMO_PROJECTS,
  ORDER_FLAKE,
  SCM_REPOS,
  SOURCE_FILES,
  lineOf,
  buildWebAssertionError,
  buildTestSource,
  buildSourceFrames,
  storyByClusterId,
  FAILURE_TEARDOWN_MS,
  failingCallDuration,
  failingStep,
  authoredFailureSteps,
  authoredBeforeEachMs,
  storyEvidenceTimes,
  storyCoverageFiles,
  INCIDENT_HOST,
  firstNavigation,
  incidentUrl,
  incidentNavigationError,
} from '../shared/demo/failure-stories.mjs';
import {
  DEMO_TEST_MANAGEMENT_CASES,
  DEMO_TEST_MANAGEMENT_CONNECTION,
  DEMO_TEST_MANAGEMENT_CREDENTIAL,
  DEMO_TEST_MANAGEMENT_CONNECTION_ID,
  DEMO_TEST_MANAGEMENT_PROJECT_KEY,
} from '../shared/demo/demo-test-management.mjs';
import {
  demoTestMeta,
  demoTags,
  demoLocks,
  demoExternalId,
  buildAiUsage,
  DEMO_JIRA_ISSUES,
} from '../shared/demo/demo-test-meta.mjs';
import { computeDemoFingerprint } from '../shared/demo/demo-fingerprint.mjs';
import { demoExecutionResources, demoResourceReport } from '../shared/demo/demo-resources.mjs';
import { demoHtmlReport } from '../shared/demo/demo-run-projects.mjs';
import { demoRunPhases } from '../shared/demo/demo-run-phases.mjs';
import {
  demoBrowser,
  demoCiRunner,
  demoDeveloperMachine,
  demoParisRunner,
  demoServer,
} from '../shared/demo/demo-environments.mjs';
import { DEMO_PIWI_VERSION, DEMO_PLAYWRIGHT_VERSION } from '../shared/demo/demo-versions.mjs';
import {
  environmentChangeMarkers,
  environmentDigest,
  environmentScope,
  sanitizeEnvironmentSnapshot,
} from '../shared/environment-snapshots.ts';
import { durationStats } from '../shared/utils/stats.ts';
import { runPhaseDurations } from '../shared/run-phases.ts';
import { classifyFailingRun, classifyQuietRun, FLAKY_FIX_RUNS } from '../shared/fix-verification-rule.ts';
import { causeNamedByTests, incidentalCatchCauses, samePath, testIdentity } from '../shared/incidental-catch-rule.ts';
import { applyFilePatch, patchInCode, validatePatch } from '../shared/patch.ts';
import { AUTO_HEAL_KEY, DEFAULT_AUTO_HEAL, healBranchName, healDedupeKey, healSignature } from '../shared/auto-heal.ts';
import { DEFAULT_PR_FEEDBACK, PR_FEEDBACK_KEY } from '../shared/pr-feedback.ts';
import { buildRerunPlan } from '../shared/retry-command.ts';
import { evaluateGatePolicy } from '@piwitests/core/gate';
import { resourceFingerprint } from '../shared/resource-fingerprint.mjs';
import {
  WEB_DASHBOARD_PROJECT_ID,
  buildWebDashboardTestMap,
  webDashboardFinalPage,
  webDashboardPassingConsole,
  webDashboardRecordsSpans,
  webDashboardRequests,
  webDashboardStepTitles,
} from '../shared/demo/demo-test-map.mjs';
import {
  CHECKOUT_FLAKY_ERROR,
  PROJECT_AVERAGE_TEST_MS,
  PROJECT_ORIGINS,
  TEST_CLIPS,
  checkoutSkipAnnotations,
  projectOrigin,
  testModelDurationFactor,
  testModelPageVisits,
  testModelPages,
  testModelRequests,
  testModelStepIndex,
  testModelSteps,
} from '../shared/demo/demo-test-models.mjs';
import { DEMO_JOB_LATEST_BUILDS, jenkinsJobUrl, shipsCode } from '../shared/demo/demo-ci.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Overridable so concurrent callers (e.g. two unit test files regenerating in
// their own beforeAll) can each write to an isolated directory instead of
// racing on the single tracked public/demo/seed.sql.
const OUTPUT_DIR = process.env.PIWI_DEMO_SEED_OUTPUT_DIR || join(__dirname, '../public/demo');
const OUTPUT = join(OUTPUT_DIR, 'seed.sql');

// Canonical demo identities and groups — shared with the runtime app (app/demo/demo-users.ts).
const DEMO_ACCESS = JSON.parse(readFileSync(join(__dirname, '../app/demo/demo-users.json'), 'utf-8'));
const DEMO_USERS = DEMO_ACCESS.users;
const DEMO_GROUPS = DEMO_ACCESS.groups;
/** The identity the demo opens as (`DEFAULT_DEMO_USER_ID`), an administrator. */
const DEFAULT_DEMO_USER = DEMO_USERS.find((u) => u.id === 1);
/** The developer persona: their editor runs and Flake Lab experiments. */
const DEMO_DEVELOPER = DEMO_USERS.find((u) => u.username === 'riley-dev');
/** The QA personas, who triage the clusters and quarantine the tests. */
const DEMO_QA_LEAD = DEMO_USERS.find((u) => u.username === 'quinn-qa-lead');
const DEMO_QA_ENGINEER = DEMO_USERS.find((u) => u.username === 'jordan-qa');

// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * Seconds since the epoch of an ISO date or date-time. A date-time with no
 * offset reads as UTC, as a date alone does, so the seed is the same in every
 * time zone.
 */
function ts(isoDate) {
  const utc = /T[^Z+-]*$/.test(isoDate) ? `${isoDate}Z` : isoDate;
  return Math.floor(new Date(utc).getTime() / 1000);
}

function q(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'object') return `'${JSON.stringify(v).replace(/'/g, "''")}'`;
  return `'${String(v).replace(/'/g, "''")}'`;
}

// Column names are quoted: a column may be an SQL keyword (`markers.commit`).
function insert(table, rows) {
  return rows
    .map((sourceRow) => {
      const row = withTimeOrderedIds(table, sourceRow);
      const cols = Object.keys(row)
        .map((column) => `"${column}"`)
        .join(', ');
      const vals = Object.values(row).map(q).join(', ');
      return `INSERT INTO ${table} (${cols}) VALUES (${vals});`;
    })
    .join('\n');
}

// Deterministic PRNG (mulberry32) so regeneration is reproducible: identical
// inputs → identical seed.sql → identical staleness hash.
function mulberry32(seed) {
  return function () {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** The seed's draws outside the run history. */
const baseRng = mulberry32(0x5eed);
let rng = baseRng;
/**
 * A source of draws of its own, for one part of the history (a project's failure schedule, one run): what one part
 * draws never moves another's.
 */
function partRng(...keys) {
  let seed = 0x5eed;
  for (const key of keys) seed = Math.imul(seed ^ key, 0x9e3779b1) >>> 0;
  return mulberry32(seed);
}

// ── Schema (derived from Drizzle migrations) ────────────────────────────────
// Read migrations in journal order so the demo schema always matches the server
// schema automatically — no manual sync needed when columns are added.
// The --> statement-breakpoint markers are Drizzle meta-comments; strip them so
// sql.js only sees plain SQL statements.
const MIGRATIONS_DIR = join(__dirname, '../server/database/migrations');
const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, 'meta/_journal.json'), 'utf-8'));

const SCHEMA = journal.entries
  .sort((a, b) => a.idx - b.idx)
  .map((entry) =>
    readFileSync(join(MIGRATIONS_DIR, `${entry.tag}.sql`), 'utf-8')
      .replace(/--> statement-breakpoint/g, '')
      .trim(),
  )
  .join('\n\n');

// ── Fingerprints (real algorithm mirror) ───────────────────────────────────
// One fingerprint per story; every per-case error variant of a story MUST hash
// identically (a frame is part of the hash only for a generic error), or the
// seed aborts.

const storyFingerprints = new Map();
for (const story of FAILURE_STORIES) {
  const fps = await Promise.all(story.failingCases.map((fc) => computeDemoFingerprint(fc.error)));
  for (const fp of fps.slice(1)) {
    if (fp.fingerprint !== fps[0].fingerprint) {
      throw new Error(`Story ${story.key}: per-case error variants produce different fingerprints`);
    }
  }
  storyFingerprints.set(story.clusterId, fps[0]);
}

// ── Demo data ─────────────────────────────────────────────────────────────

// The newest day of the seed's history: the checkout project's latest push runs at this time.
const BASE_START_MS = new Date('2025-04-25T08:30:00Z').getTime();
/** Midnight UTC of the newest day. */
const NEWEST_DAY_MS = Date.UTC(
  new Date(BASE_START_MS).getUTCFullYear(),
  new Date(BASE_START_MS).getUTCMonth(),
  new Date(BASE_START_MS).getUTCDate(),
);
/**
 * The day of each project's first CI run, in days before the newest day: E2E Checkout, API Integration and UI
 * Components have run for 90 days, Mobile Safari and Web Dashboard started later. The runs older than the stored
 * history are in the archived rollups.
 */
const PROJECT_FIRST_DAY = { 1: 89, 2: 89, 3: 89, 4: 37, 5: 61 };
/** When a project was created: the morning before its first CI run. */
const projectCreatedAt = (projectId) =>
  Math.floor((NEWEST_DAY_MS - (PROJECT_FIRST_DAY[projectId] + 1) * 86_400_000 + 10 * 3_600_000) / 1000);

// Tags
// Colors come from the curated TAG_COLOR_PALETTE (Tailwind 500 shades) so the
// demo shows the same tag styling users get. Keep them hex — TagBadge accepts
// any CSS color, but hex is what the tag editor stores.
const TAGS = [
  { id: 1, text: 'smoke', color: '#14b8a6', created_at: ts('2025-03-01'), updated_at: ts('2025-03-01') },
  { id: 2, text: 'regression', color: '#6366f1', created_at: ts('2025-03-01'), updated_at: ts('2025-03-01') },
  { id: 3, text: 'critical', color: '#ef4444', created_at: ts('2025-03-15'), updated_at: ts('2025-03-15') },
  { id: 4, text: 'performance', color: '#f59e0b', created_at: ts('2025-04-01'), updated_at: ts('2025-04-01') },
];

/** The Jenkins credential the re-run jobs of every project but API Integration name (`CREDENTIALS`). */
const QA_BOT_CREDENTIAL_ID = 6;
/** The per-user Jenkins credential API Integration's Nightly in your name runs with: each person's own token. */
const PER_USER_CREDENTIAL_ID = 7;

/**
 * The CI actions of a project whose tests run in one Jenkins job: a single action, the default for re-runs (the
 * failure pages' Re-run in CI), for Run on CI and for tagged tests, that dispatches under the qa-bot credential's
 * destination.
 */
function jenkinsRerun(actionId, job) {
  return {
    enabled: true,
    actions: [
      {
        id: actionId,
        name: 'Re-run failed tests',
        target: {
          type: 'ci-server',
          preset: 'jenkins',
          credentialId: QA_BOT_CREDENTIAL_ID,
          fields: { job, ref: 'main' },
        },
        inputs: [],
        accepts: ['tests', 'suite', 'tags'],
      },
    ],
    defaults: { rerun: actionId, suite: actionId, tags: actionId },
  };
}

/**
 * The CI action a re-run of a project's run picks, as `pickCiAction` does for a run of that environment: the action
 * of its environment that accepts tests, else the project's default for re-runs.
 */
function rerunActionOf(projectId, environment) {
  const { actions, defaults } = PROJECTS.find((p) => p.id === projectId).ci_rerun;
  const accepting = actions.filter((a) => a.accepts.includes('tests'));
  return (
    accepting.find((a) => a.environment && a.environment.toLowerCase() === environment?.toLowerCase()) ??
    accepting.find((a) => a.id === defaults.rerun) ??
    accepting[0]
  );
}

// Projects. Every project re-runs its failed tests in CI: API Integration through several Jenkins jobs, the others
// through one job each (`jenkinsRerun`).
const PROJECTS = [
  {
    id: 1,
    name: 'e2e-checkout',
    label: 'E2E Checkout',
    description: 'End-to-end tests for the checkout flow',
    created_at: projectCreatedAt(1),
    updated_at: ts('2025-04-25T08:30:00'),
    // Targets the checkout suite misses, so the demo report has missed targets in its risks.
    targets: { testPassRate: 99, maxFlakyTests: 2, maxMedianTimeToFixDays: 3 },
    ci_rerun: jenkinsRerun('rerun-checkout', 'checkout'),
    // The checkout tests' IDs (`demoExternalId`) open in the demo's test management tool.
    external_id_url: 'https://tcm.example.com/case/{id}',
    // Keys in test tags: the checkout tests carry a story key (SHOP-1234) and a test case key (SHOP-T123). The issue
    // pattern reads only the story key and the test case pattern only the test case key, so no tag matches both.
    tag_keys: { issue: '^[A-Z][A-Z0-9]+-[0-9]+$', testCase: '^SHOP-T[0-9]+$' },
    // Its CI runs' workers can be watched, a failing CI test waits at its failure for the people who may control the
    // run (the simulator's Held CI failure), and they may pause a CI test they watch (its Paused CI test).
    live_view: 1,
    live_view_hold: 1,
    live_view_hold_minutes: 5,
    live_view_pause: 1,
  },
  {
    id: 2,
    name: 'api-integration',
    label: 'API Integration',
    description: 'Integration tests for REST API endpoints',
    created_at: projectCreatedAt(2),
    updated_at: ts('2025-04-25T07:15:00'),
    // The API serves several tenants from one build: every run Piwi starts, and every command it gives to copy, picks
    // this one.
    run_variables: [{ name: 'TENANT', value: 'acme' }],
    // Re-runs go to a Jenkins job, so its failure pages offer Re-run in CI and
    // the CI settings list its CI actions, each naming the Jenkins credential.
    // Nightly runs tagged tests and Smoke does not, so the project page's run
    // dialog shows Smoke disabled for them, with the reason.
    ci_rerun: {
      enabled: true,
      actions: [
        {
          id: 'rerun-failed-tests',
          name: 'Re-run failed tests',
          // No base URL: the credential's destination is the one it dispatches under.
          target: {
            type: 'ci-server',
            preset: 'jenkins',
            credentialId: 1,
            fields: { job: 'api/integration', ref: 'main' },
          },
          inputs: [],
          accepts: ['tests'],
        },
        {
          id: 'smoke-staging',
          name: 'Smoke · staging',
          target: {
            type: 'ci-server',
            preset: 'jenkins',
            baseUrl: 'https://jenkins.example.com/',
            credentialId: 1,
            fields: { job: 'api/smoke', ref: 'main' },
          },
          inputs: [{ name: 'TARGET_ENV', kind: 'fixed', value: 'staging' }],
          accepts: ['tests', 'suite'],
          environment: 'staging',
        },
        {
          id: 'nightly-jenkins',
          name: 'Nightly · Jenkins',
          target: {
            type: 'ci-server',
            preset: 'jenkins',
            baseUrl: 'https://jenkins.example.com/',
            credentialId: 1,
            fields: { job: 'api/nightly', ref: 'main' },
          },
          inputs: [{ name: 'SUITE', kind: 'choice', options: ['smoke', 'regression', 'full'], default: 'regression' }],
          accepts: ['suite', 'tags', 'flakeLab'],
        },
        {
          // A per-user credential: the build runs in the name of whoever starts it, with their own Jenkins token.
          id: 'nightly-in-your-name',
          name: 'Nightly · in your name',
          target: {
            type: 'ci-server',
            preset: 'jenkins',
            credentialId: PER_USER_CREDENTIAL_ID,
            fields: { job: 'api/nightly', ref: 'main' },
          },
          inputs: [],
          accepts: ['suite'],
        },
      ],
      defaults: {
        rerun: 'rerun-failed-tests',
        suite: 'smoke-staging',
        tags: 'nightly-jenkins',
        flakeLab: 'nightly-jenkins',
      },
    },
  },
  {
    id: 3,
    name: 'ui-components',
    label: 'UI Components',
    description: 'Visual regression tests for UI components',
    created_at: projectCreatedAt(3),
    updated_at: ts('2025-04-24T16:45:00'),
    // Targets the component suite meets.
    targets: { testPassRate: 60, maxOpenClusterAgeDays: 400 },
    ci_rerun: jenkinsRerun('rerun-components', 'design-system/components'),
    // The latest runs are on feature/new-ui: the status filter keeps the
    // project's status on its default branch's full runs.
    status_filter: { environments: [], branches: [], allBranches: false, fullRunsOnly: true },
  },
  {
    id: 4,
    name: 'mobile-safari',
    label: 'Mobile Safari',
    description: 'Mobile Safari browser compatibility tests',
    created_at: projectCreatedAt(4),
    updated_at: ts('2025-04-20T12:00:00'),
    // Project-level declines with no evidence behind them, so the demo shows the
    // `declined` state: the Timeline tab offers no "Add marker" control here, and
    // with no graph rows the Test Map decline hides the Gaps tab (server probes
    // ride it, so they go too).
    capabilities: { markers: 'declined', 'test-map': 'declined' },
    ci_rerun: jenkinsRerun('rerun-mobile-safari', 'mobile-web/safari'),
    // The newest run repeats one file on the developer's laptop: the status filter keeps the project's status on its
    // default branch's full runs.
    status_filter: { environments: [], branches: [], allBranches: false, fullRunsOnly: true },
  },
  {
    id: 5,
    name: 'web-dashboard',
    label: 'Web Dashboard',
    description: 'Cross-browser tests for the SaaS admin dashboard',
    created_at: projectCreatedAt(5),
    updated_at: ts('2025-04-25T09:10:00'),
    ci_rerun: jenkinsRerun('rerun-dashboard', 'admin-dashboard/e2e'),
  },
];

// Record each project's default branch from its SCM repo, so branch-aware
// baselines, flakiness scoping and the default-branch resolver have real data,
// and the repository its runs name, as the first of them pins it.
for (const project of PROJECTS) {
  project.default_branch = SCM_REPOS[project.id]?.defaultBranch ?? 'main';
  project.repository_url = SCM_REPOS[project.id]?.repositoryUrl ?? null;
}

// Project-tag associations
const PROJECT_TAGS = [
  { project_id: 1, tag_id: 1 }, // e2e-checkout → smoke
  { project_id: 1, tag_id: 3 }, // e2e-checkout → critical
  { project_id: 2, tag_id: 2 }, // api-integration → regression
  { project_id: 3, tag_id: 1 }, // ui-components → smoke
  { project_id: 3, tag_id: 4 }, // ui-components → performance
  { project_id: 4, tag_id: 2 }, // mobile-safari → regression
  { project_id: 5, tag_id: 2 }, // web-dashboard → regression
  { project_id: 5, tag_id: 3 }, // web-dashboard → critical
];

// Where e2e-checkout's application runs, for the browser extension (millisecond timestamps).
const URL_PATTERN_TIME = new Date('2025-04-20T09:00:00Z').getTime();
const PROJECT_URL_PATTERNS = [
  {
    pattern: 'https://staging.checkout.example.com/**',
    environment: 'staging',
    branch: 'develop',
    path_prefix: null,
    test_path_prefix: null,
  },
  {
    pattern: 'https://checkout.example.com/**',
    environment: 'production',
    branch: null,
    path_prefix: null,
    test_path_prefix: null,
  },
  // A preview deployment serving the app under /app, where the tests ran at the root.
  {
    pattern: 'https://preview.checkout.example.com/app/**',
    environment: 'preview',
    branch: null,
    path_prefix: '/app',
    test_path_prefix: null,
  },
  // A local build served at the root, where the tests ran under /shop.
  {
    pattern: 'http://localhost:4173/**',
    environment: 'local',
    branch: null,
    path_prefix: null,
    test_path_prefix: '/shop',
  },
  // The two dev servers developers' runs open (`PROJECT_ORIGINS[1].development`), which Local takes by its alias.
  ...['http://localhost:3000/**', 'http://localhost:5173/**'].map((pattern) => ({
    pattern,
    environment: 'local',
    branch: null,
    path_prefix: null,
    test_path_prefix: null,
  })),
].map((p, position) => ({
  id: position + 1,
  project_id: 1,
  ...p,
  position,
  created_at: URL_PATTERN_TIME,
  updated_at: URL_PATTERN_TIME,
}));

// ── Bug reports (sent from a Piwi Picker recording) ────────────────────────
// One open report on the checkout project, with the steps a tester recorded on
// staging, the value the page showed, and the evidence they chose to send.
const BUG_REPORT_TIME = Math.floor(new Date('2025-04-24T15:20:00Z').getTime() / 1000);
const bugTarget = (t) => ({ tagName: 'button', role: null, accessibleName: null, testId: null, text: null, ...t });
const BUG_REPORTS = [
  {
    id: 1,
    project_id: 1,
    title: 'Coupon not applied to the total',
    note: null,
    page_key: '/cart',
    path: '/cart',
    origin: 'https://staging.checkout.example.com',
    status: 'open',
    steps: {
      v: 1,
      title: 'Coupon not applied to the total',
      origin: 'https://staging.checkout.example.com',
      recordedAt: 0,
      note: null,
      steps: [
        { action: 'goto', target: null, value: '/cart', redacted: false, pageUrl: '/cart', timestamp: 1 },
        {
          action: 'fill',
          target: bugTarget({
            tagName: 'input',
            role: 'textbox',
            accessibleName: 'Coupon',
            alternatives: [{ locator: "getByLabel('Coupon')", method: 'getByLabel', score: 90 }],
          }),
          value: 'SPRING10',
          redacted: false,
          pageUrl: '/cart',
          timestamp: 2,
        },
        {
          action: 'click',
          target: bugTarget({
            role: 'button',
            accessibleName: 'Apply coupon',
            alternatives: [
              { locator: "getByRole('button', { name: 'Apply coupon' })", method: 'getByRole', score: 90 },
            ],
          }),
          value: null,
          redacted: false,
          pageUrl: '/cart',
          timestamp: 3,
        },
        {
          action: 'assert',
          target: bugTarget({
            tagName: 'p',
            testId: 'cart-total',
            text: 'Total: 40.00',
            alternatives: [{ locator: "getByTestId('cart-total')", method: 'getByTestId', score: 95 }],
          }),
          value: null,
          redacted: false,
          pageUrl: '/cart',
          timestamp: 4,
          assertion: {
            matcher: 'toHaveText',
            expected: 'Total: 36.00',
            actual: 'Total: 40.00',
            negated: false,
            note: 'The 10% coupon is accepted but the total does not change',
          },
        },
      ],
    },
    evidence: {
      console: [{ level: 'error', source: 'console', message: 'Coupon service failed: 500', page: '/cart', time: 4 }],
      consoleDropped: 0,
      requests: [{ method: 'POST', url: '/api/cart/coupon', status: 500, page: '/cart', time: 4 }],
      requestsDropped: 0,
      screenshots: [],
      screenshotNote: 'none was taken',
      outline:
        '- main:\n  - heading "Your cart" [level=1]\n  - textbox "Coupon": SPRING10\n  - button "Apply coupon"\n  - paragraph: "Total: 40.00"',
    },
    context: {
      origin: 'https://staging.checkout.example.com',
      pageKey: '/cart',
      path: '/cart',
      browser: 'Chrome 141',
      userAgent: null,
      viewport: { width: 1440, height: 900 },
      time: 0,
      extensionVersion: '0.41.0',
    },
    language: 'en',
    created_at: BUG_REPORT_TIME,
    updated_at: BUG_REPORT_TIME,
  },
  // Fixed and closed by hand with no test naming it: the fixed-without-test gap.
  {
    id: 2,
    project_id: 1,
    title: 'Gift card balance shown twice',
    note: null,
    page_key: '/checkout',
    path: '/checkout',
    origin: 'https://staging.checkout.example.com',
    status: 'closed',
    steps: {
      v: 1,
      title: 'Gift card balance shown twice',
      origin: 'https://staging.checkout.example.com',
      recordedAt: 0,
      note: null,
      steps: [
        { action: 'goto', target: null, value: '/checkout', redacted: false, pageUrl: '/checkout', timestamp: 1 },
      ],
    },
    evidence: {
      console: [],
      consoleDropped: 0,
      requests: [],
      requestsDropped: 0,
      screenshots: [],
      screenshotNote: 'none was taken',
      outline: '- main:\n  - heading "Checkout" [level=1]',
    },
    context: {
      origin: 'https://staging.checkout.example.com',
      pageKey: '/checkout',
      path: '/checkout',
      browser: 'Chrome 141',
      userAgent: null,
      viewport: { width: 1440, height: 900 },
      time: 0,
      extensionVersion: '0.41.0',
    },
    language: 'en',
    closed_at: BUG_REPORT_TIME - 6 * 3600,
    created_at: BUG_REPORT_TIME - 86_400,
    updated_at: BUG_REPORT_TIME - 6 * 3600,
  },
];
const BUG_REPRODUCTIONS = [
  {
    id: 1,
    bug_report_id: 1,
    source: 'replay',
    verdict: 'reproduced',
    diverged_at: null,
    origin: 'http://localhost:3000',
    user_agent: null,
    created_at: BUG_REPORT_TIME + 3600,
  },
];

// ── Timeline markers (dated project events overlaid on the trend charts) ────
// Dated within project 1's run window (newest run 2025-04-25T08:30Z, ~8h apart)
// so they land on the charts. Timestamps are rebased to load time like the runs.

// App settings — the `ai` key marks the demo's simulated provider as configured,
// so the setup page's AI probe reports active, matching the settings surface.
const APP_SETTINGS = [
  {
    key: 'ai',
    value: {
      autoDiagnose: false,
      roles: {
        diagnosis: { provider: 'demo', model: 'demo-simulated', baseUrl: null, apiKey: null },
      },
    },
    updated_at: ts('2025-04-20T09:00:00'),
  },
  // Run on my machine is off until an administrator turns it on; the demo turns it on, so its simulated desktop app
  // takes the requests of the run and test pages.
  {
    key: 'capabilities',
    value: { decisions: { 'machine-runs': 'enabled' } },
    updated_at: ts('2025-04-20T09:00:00'),
  },
  // Settings → Source control: the GitHub credential every project without its own reads its repository with.
  {
    key: 'scm_credentials',
    value: { ids: [3] },
    updated_at: ts('2025-04-02T09:00:00'),
  },
  // Settings → Auto-heal: on for E2E Checkout, opening ready pull requests.
  {
    key: AUTO_HEAL_KEY,
    value: { ...DEFAULT_AUTO_HEAL, enabled: true, projects: [1], draft: false },
    updated_at: ts('2025-04-20T09:00:00'),
  },
  // Settings → Pull request feedback: a comment on the pull request a run belongs to, and no commit status, which
  // every run would post.
  {
    key: PR_FEEDBACK_KEY,
    value: { ...DEFAULT_PR_FEEDBACK, enabled: true, status: false },
    updated_at: ts('2025-04-20T09:00:00'),
  },
];
// Runs kept forever: the v2.4.0 release run (by the release marker linked to
// it below), one older run kept by hand, and one the reporter kept at ingest.
function keepColumnsFor(projectId, runIndex, startTime) {
  if (projectId === 1 && runIndex === 0) {
    return { kept_at: startTime, kept_by: null, keep_source: 'marker', keep_reason: 'v2.4.0' };
  }
  if (projectId === 1 && runIndex === 20) {
    return {
      kept_at: startTime + 7200,
      kept_by: null,
      keep_source: 'user',
      keep_reason: 'Reference run for the Q2 audit',
    };
  }
  if (projectId === 2 && runIndex === 10) {
    return { kept_at: startTime, kept_by: null, keep_source: 'reporter', keep_reason: null };
  }
  return { kept_at: null, kept_by: null, keep_source: null, keep_reason: null };
}

const MARKERS = [
  {
    id: 1,
    project_id: 1,
    occurred_at: ts('2025-04-20T09:00:00Z'),
    label: 'Enabled strict CSP in production',
    description: 'Tightened the content-security-policy header on the prod storefront.',
    category: 'config',
    environment: 'production',
    source: 'manual',
    run_id: null,
    created_at: ts('2025-04-20T09:00:00Z'),
    updated_at: ts('2025-04-20T09:00:00Z'),
  },
];

// ── Test suites & cases (from the fixture module) ──────────────────────────

const TEST_SUITES = [];
const TEST_CASES = [];
let tsId = 1;
let tcId = 1;
const suiteLookup = {}; // projectId → filePath → suiteId
const caseIdsByProject = {}; // projectId → [caseId] (in DEMO_PROJECTS order)
const caseById = new Map(); // caseId → { projectId, file, title, declLine, declColumn }
const caseIdByKey = new Map(); // `${projectId}\x00${file}\x00${title}` → caseId

// Cases that are prone to flake (retry-pass) — their `flaky_root_cause` is set
// coherently instead of at random. Tags and `piwi:` ownership come from the
// shared demo-test-meta module (the same rules the run simulator uses). A case
// whose failed attempts no dedicated block below writes carries the error its
// failed attempt reports, as the reporter would capture it.

const darkModeAssertion = "await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');";
/** The call site of a step of a test's model, by index from its first (negative from its last). */
const modelCallSite = (projectId, title, index) => testModelSteps(projectId, title, '').at(index).location;
const FLAKY_CASES = {
  1: { title: 'should apply discount code', rootCause: 'timing' },
  2: {
    title: 'GET /search handles empty query',
    rootCause: 'network',
    error:
      'Error: apiRequestContext.get: socket hang up\n' +
      'Call log:\n' +
      `  - → GET ${projectOrigin(2, 'staging')}/search?q=\n` +
      `    at ${modelCallSite(2, 'GET /search handles empty query', 0)}`,
    // The call its error names, which never answered on the failed attempt, and the error the reporter records for it.
    failedRequest: { method: 'GET', path: '/search?q=', failure: 'socket hang up' },
  },
  // Fixed, and verified by the flake-lab experiments below: it passes on the project's newest `quietRuns` runs.
  3: { title: 'Table pagination works correctly', rootCause: 'timing', quietRuns: 5 },
  4: {
    title: 'Pull to refresh triggers reload',
    rootCause: 'timing',
    error:
      'Error: expect(locator).toBeVisible() failed\n\n' +
      "Locator: getByTestId('refresh-spinner')\n" +
      'Expected: visible\n' +
      'Timeout: 2000ms\n' +
      'Error: element(s) not found\n' +
      `    at ${modelCallSite(4, 'Pull to refresh triggers reload', -1)}`,
  },
  // Its failures follow `updates the organization name` having not finished
  // when it started (ORDER_FLAKE): the order root cause its classification reads.
  5: {
    title: 'toggles dark mode',
    rootCause: 'order',
    error: buildWebAssertionError({
      matcher: 'expect(locator).toHaveAttribute(expected)',
      locator: "locator('html')",
      expected: '"dark"',
      received: '"light"',
      timeoutMs: 5000,
      callLog: [
        'Expect "toHaveAttribute" with timeout 5000ms',
        "waiting for locator('html')",
        '  9 × locator resolved to <html lang="en" data-theme="light">…</html>',
        '    - unexpected value "light"',
      ],
      frames: [
        {
          file: 'tests/admin/settings.spec.ts',
          line: lineOf(SOURCE_FILES['tests/admin/settings.spec.ts'], darkModeAssertion),
          column: 40,
        },
      ],
    }),
  },
};

for (const proj of DEMO_PROJECTS) {
  suiteLookup[proj.id] = {};
  for (const [fp, def] of Object.entries(proj.suites)) {
    suiteLookup[proj.id][fp] = tsId;
    TEST_SUITES.push({
      id: tsId,
      project_id: proj.id,
      file_path: fp,
      suite_path: def.suitePath.join('\x1f'),
      mode: def.mode,
      annotations: JSON.stringify(def.annotations),
      created_at: 0,
      updated_at: 0,
    });
    tsId++;
  }

  caseIdsByProject[proj.id] = [];
  for (const c of proj.cases) {
    const flaky = FLAKY_CASES[proj.id]?.title === c.title ? FLAKY_CASES[proj.id] : null;
    TEST_CASES.push({
      id: tcId,
      project_id: proj.id,
      file_path: c.file,
      suite_path: proj.suites[c.file]?.suitePath.join('\x1f') ?? '',
      suite_id: suiteLookup[proj.id][c.file] ?? null,
      title: c.title,
      external_id: demoExternalId(c.file, proj.cases.indexOf(c)),
      display_title: null,
      flaky_root_cause: flaky?.rootCause ?? null,
      tags: JSON.stringify(demoTags(c.file, proj.cases.indexOf(c))),
      locks: JSON.stringify(demoLocks(c.file, proj.cases.indexOf(c))),
      owner: demoTestMeta(c.file, proj.cases.indexOf(c))?.owner ?? null,
      priority: demoTestMeta(c.file, proj.cases.indexOf(c))?.priority ?? null,
      feature: demoTestMeta(c.file, proj.cases.indexOf(c))?.feature ?? null,
      link: null,
      created_at: 0,
      updated_at: 0,
    });
    caseIdsByProject[proj.id].push(tcId);
    caseById.set(tcId, { projectId: proj.id, ...c });
    caseIdByKey.set(`${proj.id}\x00${c.file}\x00${c.title}`, tcId);
    tcId++;
  }
}

/** Story cluster membership: caseId → story, per project. */
const storyByCaseId = new Map(); // caseId → { story, failingCase }
for (const story of FAILURE_STORIES) {
  for (const fc of story.failingCases) {
    const caseId = caseIdByKey.get(`${story.projectId}\x00${story.specFile}\x00${fc.title}`);
    if (!caseId) throw new Error(`Story ${story.key}: failing case not found: ${fc.title}`);
    storyByCaseId.set(caseId, { story, failingCase: fc });
  }
}

// ── Test runs + test_runs_cases ────────────────────────────────────────────

// Simple URL normalizer for seed data (mirrors shared/utils/route.ts)
function seedNormalizeUrl(url) {
  try {
    const parsed = new URL(url);
    let pathname = parsed.pathname;
    pathname = pathname.replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, '/:uuid');
    pathname = pathname.replace(/\/\d+(?=\/|$)/g, '/:id');
    return `${parsed.protocol}//${parsed.host}${pathname}`;
  } catch {
    return url;
  }
}

const TEST_RUNS = [];
const TEST_RUNS_CASES = [];
// Content-addressed payloads (the page each locator call ran on), one per distinct content.
const CASE_PAYLOADS = [];
const casePayloadIds = new Map();

/**
 * The `piwi-locator-pages` payload the capture fixtures would have recorded for
 * a case of this project: each step with a call site and a page, on the
 * run's origin. Null when the project's steps record none.
 */
function locatorPagesPayloadId(proj, runOrigin) {
  if (!runOrigin) return null;
  const origin = new URL(runOrigin).origin;
  const entries = proj.stepTitles
    .filter((st) => st.location && st.page && st.params?.locator)
    .map((st) => ({ location: st.location, locator: st.params.locator, origin, page: st.page, arrival: !!st.arrival }));
  if (entries.length === 0) return null;
  const content = JSON.stringify(entries);
  const key = `${proj.id}\x00${content}`;
  if (!casePayloadIds.has(key)) {
    const id = CASE_PAYLOADS.length + 1;
    CASE_PAYLOADS.push({
      id,
      project_id: proj.id,
      hash: createHash('sha256').update(content).digest('hex'),
      content,
      size: content.length,
      created_at: ts('2025-04-01'),
    });
    casePayloadIds.set(key, id);
  }
  return casePayloadIds.get(key);
}
const NETWORK_REQUESTS = [];
const REPORTS = [];
const FAILURE_CLUSTERS = [];

/** The run metadata naming `ids`' test cases as tests whose tags were cut, as the reporter records them. */
function demoTagsTruncated(ids) {
  const examples = ids.map((id, k) => {
    const { file, title, declLine } = caseById.get(id);
    const suitePath = (TEST_CASES.find((c) => c.id === id).suite_path || '').split('\x1f').filter(Boolean);
    return { filePath: file, ...(suitePath.length ? { suitePath } : {}), title, line: declLine, dropped: k + 2 };
  });
  return { tests: examples.length, examples };
}

let runId = 1;
let trcId = 1;
let reportId = 1;
let nrId = 1;

const clusterStats = {};
for (const story of FAILURE_STORIES) {
  clusterStats[story.clusterId] = {
    occurrences: 0,
    firstRunId: null,
    lastRunId: null,
    firstStartMs: null,
    lastStartMs: null,
    // Distinct runs this cluster failed in, newest first. `occurrences` counts
    // retries too, so it cannot be used to find the runs where it went quiet.
    failedRuns: [],
  };
}

// Each project's CI: the environment its main runs test, its clock and its test durations. Failure scheduling is
// story-driven (see below), so there is no blanket failure rate: only the flaky (retry-pass) rate is a dial here.
// A project runs its whole suite every night (`nightly`), and on the pushes of a working day: `pushes` is the chance
// of a push run on a weekday, one draw per slot, and `latestPush` the time of its push on the newest day. A failing
// run at a position `interrupted` lists (from the newest) reached the suite's max failures.
const PROJECT_CONFIGS = {
  1: {
    environment: 'staging',
    nightly: '02:10',
    pushes: [0.9, 0.4],
    latestPush: '08:30',
    interrupted: [3],
    baseDuration: 145000,
    baseAvg: PROJECT_AVERAGE_TEST_MS[1],
    baseP90: 8900,
    flakyRate: 0.18,
  },
  2: {
    environment: 'staging',
    nightly: '02:25',
    pushes: [0.7, 0.1],
    latestPush: '08:04',
    interrupted: [10],
    baseDuration: 82000,
    baseAvg: PROJECT_AVERAGE_TEST_MS[2],
    baseP90: 4800,
    flakyRate: 0.12,
  },
  3: {
    environment: 'integration',
    nightly: '02:40',
    pushes: [0.4],
    latestPush: '07:41',
    interrupted: [4],
    baseDuration: 310000,
    baseAvg: PROJECT_AVERAGE_TEST_MS[3],
    baseP90: 18000,
    flakyRate: 0.2,
  },
  4: {
    environment: 'staging',
    nightly: '02:55',
    pushes: [],
    latestPush: null,
    interrupted: [2],
    baseDuration: 190000,
    baseAvg: PROJECT_AVERAGE_TEST_MS[4],
    baseP90: 12000,
    flakyRate: 0.15,
  },
  5: {
    environment: 'integration',
    nightly: '03:10',
    pushes: [0.45],
    latestPush: '08:17',
    interrupted: [5],
    baseDuration: 210000,
    baseAvg: PROJECT_AVERAGE_TEST_MS[5],
    baseP90: 11000,
    flakyRate: 0.15,
  },
};

/**
 * Clusters whose fix landed, so the demo shows the loop closing rather than only the failures, with the verdict the
 * server records for each (`replayFixVerification`): fixes the diagnosed change explains, failures that merely stopped
 * (the weaker and more common case; 9 is flaky, so it takes several quiet runs and names no commit), and one that came
 * back. A story is quiet on the runs `quiet` spans
 * (positions from the project's newest, the end excluded) and fails on the run before them where it can fire there,
 * so the first of them can carry a fix; a regression fails again on the run after them. A fix lands on the first run
 * the server reads after the last failure, at another commit; a story that stops firing earlier lands it earlier.
 */
const CLUSTER_FIXES = {
  1: { verification: 'regressed', quiet: [3, 5] },
  3: { verification: 'diagnosis-verified', quiet: [0, 6] },
  4: { verification: 'stopped-failing', quiet: [0, 9] },
  5: { verification: 'stopped-failing', quiet: [0, 3] },
  6: { verification: 'stopped-failing', quiet: [0, 3] },
  9: { verification: 'stopped-failing', quiet: [0, 9] },
  10: { verification: 'diagnosis-verified', quiet: [0, 4] },
};

/** Days of run history the seed stores, as an instance whose retention keeps 14 days holds. */
const HISTORY_DAYS = 14;

/**
 * A project's CI runs over the stored history, newest first: `{ startMs, kind }`, where `kind` is `push`, `nightly`
 * or `smoke` (the @smoke test against Production, 40 minutes after a release run, but the newest). Drawn from a clock of its own, so
 * the seed's other draws do not depend on it. `releases` maps a run's position (before the smoke runs are added) to
 * the version tagged from it.
 */
function projectSchedule(projectId, releases = new Map()) {
  const cfg = PROJECT_CONFIGS[projectId];
  const clock = mulberry32(0xc10c + projectId);
  const at = (dayStartMs, hhmm) => {
    const [h, m] = hhmm.split(':').map(Number);
    return dayStartMs + (h * 60 + m) * 60_000;
  };
  const newestDay = NEWEST_DAY_MS;
  const events = [];
  for (let day = 0; day < HISTORY_DAYS; day++) {
    const dayStartMs = newestDay - day * 86_400_000;
    const weekday = new Date(dayStartMs).getUTCDay();
    const workingDay = weekday >= 1 && weekday <= 5;
    const today = [{ startMs: at(dayStartMs, cfg.nightly), kind: 'nightly' }];
    if (day === 0) {
      if (cfg.latestPush) today.push({ startMs: at(dayStartMs, cfg.latestPush), kind: 'push' });
    } else if (workingDay) {
      // Push runs between 09:00 and 18:30, at least 45 minutes apart.
      const pushes = [];
      for (const chance of cfg.pushes) {
        if (clock() >= chance) continue;
        let minute;
        do minute = 9 * 60 + Math.floor(clock() * 570);
        while (pushes.some((other) => Math.abs(other - minute) < 45));
        pushes.push(minute);
      }
      for (const minute of pushes) today.push({ startMs: dayStartMs + minute * 60_000, kind: 'push' });
    }
    events.push(...today.sort((a, b) => b.startMs - a.startMs));
  }
  const runs = [];
  events.forEach((event, index) => {
    const release = releases.get(index) ?? null;
    // The newest release's smoke run has not started yet.
    if (release && index > 0) runs.push({ startMs: event.startMs + 40 * 60_000, kind: 'smoke', release: null });
    runs.push({ ...event, release });
  });
  return runs.sort((a, b) => b.startMs - a.startMs);
}

/** The checkout project's releases, by the position of the run each was tagged from (0 is its newest run). */
const CHECKOUT_RELEASES = new Map([
  [0, 'v2.4.0'],
  [7, 'v2.3.0'],
  [15, 'v2.2.0'],
]);
const SCHEDULES = Object.fromEntries(
  Object.keys(PROJECT_CONFIGS).map((id) => [
    id,
    projectSchedule(Number(id), Number(id) === 1 ? CHECKOUT_RELEASES : new Map()),
  ]),
);

// A project's tests and their files were created by its first CI run, its nightly run of `PROJECT_FIRST_DAY`.
for (const [projectId, cfg] of Object.entries(PROJECT_CONFIGS)) {
  const [h, m] = cfg.nightly.split(':').map(Number);
  const firstRunSec = Math.floor(
    (NEWEST_DAY_MS - PROJECT_FIRST_DAY[projectId] * 86_400_000 + (h * 60 + m) * 60_000) / 1000,
  );
  for (const row of [...TEST_SUITES, ...TEST_CASES]) {
    if (row.project_id !== Number(projectId)) continue;
    row.created_at = firstRunSec;
    row.updated_at = firstRunSec;
  }
}

// ── Environments ──────────────────────────────────────────────────────────
// Each project's environments, as `environments` stores them (`shared/handlers/environments.ts`). A manager declared
// the four the runs report (production, staging, integration, development), Local taking `development` by its alias. Each sets `TEST_ENV`, which the
// suite's config reads to load `.env.<TEST_ENV>`, and the checkout project's deployments also set their `BASE_URL`.
// Production is protected: a run Piwi starts there runs the @smoke tests only, for a project manager. Local is built
// from the checkout; Integration, Staging and Production are marked deployed. The checkout project also keeps
// `preview`, discovered from the label of a preview deployment's run and never saved by a manager: built from the
// checkout, as every environment is until a manager marks it deployed.
const ENVIRONMENT_TIME = ts('2025-04-10T09:00:00Z');
/** The run variable UI Components' Local environment adds to its own. */
const LOCAL_TIME_ZONE = { name: 'TZ', value: 'UTC' };
const DISCOVERED_ENVIRONMENT_TIME = ts('2025-04-18T14:00:00Z');

/**
 * A project's declared environments, setting `BASE_URL` for each deployment `baseUrls` names by key. The one its
 * main runs test (`ciEnvironment`, from `PROJECT_CONFIGS`) is deployed from main, the other from develop.
 */
function declaredEnvironments(ciEnvironment, baseUrls = {}) {
  const deployedFrom = (key) => (key === ciEnvironment ? 'main' : 'develop');
  const runVariables = (key) => [
    { name: 'TEST_ENV', value: key },
    ...(baseUrls[key] ? [{ name: 'BASE_URL', value: baseUrls[key] }] : []),
  ];
  return [
    {
      key: 'local',
      name: 'Local',
      description: 'Built from the run’s checkout and served by the config’s webServer.',
      aliases: ['development'],
      run_variables: runVariables('local'),
      app_from_checkout: 1,
      protected: 0,
      required_tags: null,
      env_file: null,
    },
    {
      key: 'integration',
      name: 'Integration',
      description: `Deployed from ${deployedFrom('integration')} after every merge.`,
      aliases: null,
      run_variables: runVariables('integration'),
      app_from_checkout: 0,
      protected: 0,
      required_tags: null,
      env_file: '.env.integration',
    },
    {
      key: 'staging',
      name: 'Staging',
      description: `Deployed from ${deployedFrom('staging')} after every merge. Its data is reset every night at 02:00.`,
      aliases: ['stg'],
      run_variables: runVariables('staging'),
      app_from_checkout: 0,
      protected: 0,
      required_tags: null,
      env_file: '.env.staging',
    },
    {
      key: 'production',
      name: 'Production',
      description: 'The live application, used by customers.',
      aliases: ['prod'],
      run_variables: runVariables('production'),
      app_from_checkout: 0,
      protected: 1,
      required_tags: ['@smoke'],
      env_file: '.env.production',
    },
  ];
}

const PROJECT_ENVIRONMENTS = [];
for (const project of PROJECTS) {
  const origins = PROJECT_ORIGINS[project.id];
  const baseUrls = origins
    ? Object.fromEntries(['integration', 'staging', 'production'].map((key) => [key, origins[key][0]]))
    : {};
  const own = declaredEnvironments(PROJECT_CONFIGS[project.id].environment, baseUrls).map((environment) => ({
    ...environment,
    discovered: 0,
    created_at: ENVIRONMENT_TIME,
  }));
  // The component suite's Local environment pins CI's time zone, so a run on a laptop renders dates as CI's runner does.
  if (project.id === 3) own.find((environment) => environment.key === 'local').run_variables.push(LOCAL_TIME_ZONE);
  if (project.id === 1) {
    own.push({
      key: 'preview',
      name: 'preview',
      description: null,
      aliases: null,
      run_variables: null,
      app_from_checkout: 1,
      protected: 0,
      required_tags: null,
      env_file: null,
      discovered: 1,
      created_at: DISCOVERED_ENVIRONMENT_TIME,
    });
  }
  own.forEach(({ created_at, ...environment }, position) => {
    PROJECT_ENVIRONMENTS.push({
      id: PROJECT_ENVIRONMENTS.length + 1,
      project_id: project.id,
      ...environment,
      key_fold: environment.key.toLowerCase(),
      position,
      archived_at: null,
      created_at,
      updated_at: created_at,
    });
  });
}

/**
 * The environment of a project a run's label resolves to, by the rule of `resolveEnvironment`
 * (`@piwitests/core/environments`): the label trimmed, then the key ignoring case, then an exact alias, then a `*`
 * alias, in position order. No label resolves to none; a label nothing takes stops the seed, since the server would
 * discover an environment for it.
 */
function seedEnvironmentId(projectId, label) {
  const trimmed = typeof label === 'string' ? label.trim() : '';
  if (trimmed === '') return null;
  const lower = trimmed.toLowerCase();
  const own = PROJECT_ENVIRONMENTS.filter((e) => e.project_id === projectId);
  const exact = (alias) => !alias.includes('*') && alias.toLowerCase() === lower;
  const glob = (alias) =>
    alias.includes('*') && new RegExp(`^${alias.split('*').map(escapeRegExp).join('.*')}$`, 'i').test(trimmed);
  const found =
    own.find((e) => e.key_fold === lower) ??
    own.find((e) => (e.aliases ?? []).some(exact)) ??
    own.find((e) => (e.aliases ?? []).some(glob));
  if (!found) throw new Error(`Project ${projectId}: no seeded environment takes the run label ${trimmed}`);
  return found.id;
}

// API Integration reads Staging by default: its project page, its tabs and Analytics count Staging's runs until another
// environment, or All environments, is picked. The other projects read every environment.
const DEFAULT_ENVIRONMENTS = [
  {
    projectId: 2,
    environmentId: PROJECT_ENVIRONMENTS.find((e) => e.project_id === 2 && e.key === 'staging').id,
  },
];

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The `use.baseURL` of each run's Playwright projects, by run id, for the runs that record one. */
const RUN_BASE_URLS = new Map();
/** The schedule entry each CI run was made from, by run id. */
const RUN_EVENTS = new Map();
/** The `--grep` of each project's partial push runs: the spec files a branch's few changes touch. */
const RUN_GREPS = {
  1: 'cart',
  2: 'auth|orders',
  3: 'button|modal',
  4: 'navigation',
  5: 'users|reports',
};

/**
 * Whether a run's `--grep` selects a test of a Playwright project, as Playwright reads a command-line grep: a pattern
 * matched without regard to case against the test's project name, file, describe titles, title and tags.
 */
function grepSelects(grep, proj, browser, caseDef, tags) {
  const titlePath = [
    '',
    browser.projectName ?? '',
    caseDef.file,
    ...(proj.suites?.[caseDef.file]?.suitePath ?? []),
    caseDef.title,
    ...tags.map((tag) => `@${tag}`),
  ];
  return new RegExp(grep, 'i').test(titlePath.join(' '));
}

// Parallel-worker model for seeded runs: tests are pulled round-robin across a
// fixed pool of workers and run back-to-back per worker (matching the demo
// simulator), so the Workers timeline shows dense rows instead of large gaps.
const SEED_WORKER_COUNT = 4;
/** The suite-level hooks a spec file runs, by file: each worker that runs one of its tests runs the hook first. */
const SUITE_HOOKS = {
  'tests/api/products.spec.ts': {
    title: 'beforeAll hook',
    location: `tests/api/products.spec.ts:${lineOf(SOURCE_FILES['tests/api/products.spec.ts'], 'test.beforeAll(')}:8`,
    ms: 160,
  },
};
const SEED_WORKER_GAP_MS = 200;
/** How long after a test starts its first captured request fires. */
const SEED_FIRST_REQUEST_OFFSET_MS = 120;
/** Idle time between one captured request finishing and the next starting. */
const SEED_REQUEST_GAP_MS = 35;
/** How long after its step starts the first request a step makes fires. */
const SEED_STEP_REQUEST_OFFSET_MS = 15;

/**
 * A framework segment's share `f` of a test lasting `durationMs`, clamped
 * between `min` and `max` ms so it stays visible without overflowing a short test.
 */
function segmentMs(durationMs, f, min, max) {
  return Math.max(min, Math.min(max, Math.round(durationMs * f)));
}

/** The `Before Hooks` parts of a test lasting `durationMs`: its context and page fixtures, then its beforeEach hook. */
function seedBeforeHooks(durationMs) {
  return {
    context: segmentMs(durationMs, 0.04, 40, 120),
    page: segmentMs(durationMs, 0.03, 30, 90),
    beforeEach: segmentMs(durationMs, 0.06, 60, 200),
  };
}

/**
 * Build realistic `step_events` for a seeded case: the `Before Hooks` and
 * `After Hooks` sections with the hooks and fixtures they ran (as the reporter
 * records them), framework-injected waits, and — for wait-heavy cases — an
 * explicit `Wait for timeout` sleep that counts as wasted time under the
 * default wasted-wait patterns. `beforeHooks` sizes the before hooks (a case
 * running authored steps passes the beforeEach hook that holds them, 0 when
 * its spec has none). A test of a project with no browser (`browserless`)
 * sets up its `request` fixture in place of the context and the page, and
 * waits on no page. Segment offsets are emitted as absolute epoch ms anchored
 * to the case's start so the timeline can place each segment. Returns the
 * events plus the total wasted ms (sum of the explicit timeout sleeps).
 */
function buildSeedStepEvents(caseStartMs, caseDuration, location, waitHeavy, beforeHooks = null, browserless = false) {
  const events = [];
  let offset = 0;
  const seg = (title, category, duration, status, loc = null, hooks = null) => {
    const event = { title, category, startedAt: caseStartMs + offset, duration, status, location: loc };
    if (hooks) event.hooks = hooks;
    events.push(event);
    offset += duration;
  };
  const frac = (f, min, max) => segmentMs(caseDuration, f, min, max);

  const { context, page, beforeEach } = beforeHooks ?? seedBeforeHooks(caseDuration);
  const fixtures = browserless
    ? [{ title: 'Fixture "request"', category: 'fixture', duration: context + page }]
    : [
        { title: 'Fixture "context"', category: 'fixture', duration: context },
        { title: 'Fixture "page"', category: 'fixture', duration: page },
      ];
  seg('Before Hooks', 'hook', context + page + beforeEach, 'passed', null, [
    ...fixtures,
    ...(beforeEach > 0 ? [{ title: 'beforeEach hook', category: 'hook', duration: beforeEach }] : []),
  ]);
  // Framework-injected navigation wait — not wasted.
  if (!browserless) seg('Wait for load state', 'wait', frac(0.1, 80, 600), 'passed');

  let wastedMs = 0;
  if (waitHeavy) {
    // Explicit author sleep — wasted under DEFAULT_WASTED_WAIT_PATTERNS.
    const timeoutDur = frac(0.18, 400, 2500);
    seg('Wait for timeout', 'wait', timeoutDur, 'wasted', location);
    wastedMs += timeoutDur;
  }
  // Wait for selector — framework-injected, not wasted.
  if (!browserless) seg('Wait for selector', 'wait', frac(0.06, 40, 500), 'passed');
  // Teardown closes the test, after its body.
  const afterHooks = frac(0.05, 50, 160);
  const afterEach = Math.round(afterHooks * 0.6);
  offset = Math.max(offset, caseDuration - afterHooks);
  seg('After Hooks', 'hook', afterHooks, 'passed', null, [
    { title: 'afterEach hook', category: 'hook', duration: afterEach },
    {
      title: browserless ? 'Fixture "request"' : 'Fixture "page"',
      category: 'fixture',
      duration: afterHooks - afterEach,
    },
  ]);

  return { stepEvents: events, wastedMs };
}

/** Shape one themed step into the stored flat form, carrying its optional target/params. */
function shapeStep(src, duration, startTime) {
  const step = { title: src.title, duration, category: src.category, startTime };
  // Playwright 1.63 shape (some projects only): the target in `subtitle`,
  // curated arguments in `params`.
  if (src.subtitle) step.subtitle = src.subtitle;
  if (src.params) step.params = src.params;
  if (src.location) step.location = src.location;
  return step;
}

/** `file:line` of a `file:line:col` location. */
const fileLineOf = (location) => location?.replace(/:\d+$/, '') ?? null;

const modelLocationsCache = new Map();
/**
 * When each step of a test's model started in one execution, by index: the stored step at its call site, in order;
 * null for a step the execution never reached, and for a test outside the model.
 */
function modelStepStarts(projectId, title, steps) {
  const key = `${projectId}\x00${title}`;
  if (!modelLocationsCache.has(key)) {
    modelLocationsCache.set(key, testModelSteps(projectId, title, '')?.map((step) => step.location) ?? null);
  }
  const locations = modelLocationsCache.get(key);
  if (!locations) return null;
  let from = 0;
  return locations.map((location) => {
    const at = steps.findIndex((step, i) => i >= from && step.location === location);
    if (at < 0) return null;
    from = at + 1;
    return steps[at].startTime;
  });
}

/**
 * The project as one of its tests runs it, at `runOrigin`: a test runs the steps of its own spec, from the Test Map
 * model for a web-dashboard test and from its test model for the others, and a failing one stops at the call its
 * error names; a test outside both runs its project's themed steps.
 */
function stepsProjectFor(proj, title, failing, runOrigin) {
  let own =
    proj.id === WEB_DASHBOARD_PROJECT_ID ? webDashboardStepTitles(title) : testModelSteps(proj.id, title, runOrigin);
  if (!own) return proj;
  const failingAt = failing ? fileLineOf(failing.call.location) : null;
  const stop = failingAt ? own.findIndex((st) => fileLineOf(st.location) === failingAt) : -1;
  if (stop >= 0) own = own.slice(0, stop + 1);
  return { ...proj, stepTitles: own };
}

/**
 * Scale a project's themed step titles to a case duration, laying each step's
 * absolute `startTime` end-to-end from `caseStartMs` so the failure timeline
 * places them on a real clock rather than estimating from durations. A themed
 * step with `children` becomes a `test.step`-style parent whose children lay
 * end-to-end inside its window, so the timeline's per-test waterfall nests them
 * by containment — the flat, pre-order shape Playwright's own step tree stores.
 */
function buildSteps(proj, caseDuration, caseStartMs) {
  const total = proj.stepTitles.reduce((s, st) => s + st.weight, 0);
  let cursor = caseStartMs;
  const out = [];
  for (const st of proj.stepTitles) {
    const duration = Math.round((st.weight / total) * caseDuration);
    const startTime = cursor;
    cursor += duration;
    out.push(shapeStep(st, duration, startTime));

    if (Array.isArray(st.children) && st.children.length > 0 && duration > 0) {
      const childTotal = st.children.reduce((s, c) => s + (c.weight || 1), 0);
      let childCursor = startTime;
      st.children.forEach((child, i) => {
        // Distribute the parent's window across its children; the last child
        // ends exactly at the parent's end so containment stays clean.
        const last = i === st.children.length - 1;
        const childDur = last
          ? Math.max(1, startTime + duration - childCursor)
          : Math.max(1, Math.round(((child.weight || 1) / childTotal) * duration));
        out.push(shapeStep(child, childDur, childCursor));
        childCursor += childDur;
      });
    }
  }
  return out;
}

/** A placed story step (`at`, ms from the test start) in the stored form, with its absolute `startTime`. */
function storedStep({ at, ...step }, caseStartMs) {
  const { title, duration, category, ...rest } = step;
  return { title, duration, category, startTime: caseStartMs + at, ...rest };
}

/**
 * The steps of a failing story case and how long it ran, from its error: the
 * failing call ends the steps, and lasts until the test timeout, for its own
 * action or expect timeout, or as long as the step it stands in for when it
 * failed without one. A case with authored steps runs those, stretched by how
 * fast this run drew it, once its fixtures are set up, and its beforeEach hook
 * (`beforeHooks`) holds the authored steps its spec runs there; any other runs
 * the project's themed steps with the failing call in place of the last one,
 * and a `test.step` around that one grows to hold it. `drawnMs` is the
 * duration drawn for the case, kept when the error says nothing about time.
 */
function storyFailureLayout(proj, failing, drawnMs, avgMs, caseStartMs) {
  const scale = drawnMs / avgMs;
  const { context, page } = seedBeforeHooks(drawnMs);
  const authored = authoredFailureSteps(failing, { scale, startMs: context + page });
  if (authored) {
    const step = authored.at(-1);
    return {
      steps: authored.map((s) => storedStep(s, caseStartMs)),
      step,
      durationMs: step.at + step.duration + FAILURE_TEARDOWN_MS,
      beforeHooks: { context, page, beforeEach: authoredBeforeEachMs(failing, { scale }) },
    };
  }
  const steps = buildSteps(proj, drawnMs, caseStartMs);
  const last = steps[steps.length - 1];
  const at = last.startTime - caseStartMs;
  const duration = failingCallDuration(failing.call, at, last.duration);
  steps[steps.length - 1] = storedStep(failingStep(failing, at, duration), caseStartMs);
  const end = last.startTime + duration;
  for (const parent of steps.slice(0, -1)) {
    const holdsLast =
      parent.category === 'test.step' &&
      parent.startTime <= last.startTime &&
      parent.startTime + parent.duration >= last.startTime + last.duration;
    if (holdsLast) parent.duration = Math.max(parent.duration, end - parent.startTime);
  }
  return {
    steps,
    step: { at, duration },
    durationMs: duration === last.duration ? drawnMs : at + duration + FAILURE_TEARDOWN_MS,
    beforeHooks: null,
  };
}

/**
 * Re-anchor a story's backend log entries onto the request that produced them.
 * The stories carry one illustrative epoch clock shared by every run, so used
 * verbatim the entries land wherever that clock sits relative to each run
 * (minutes to days away from the request). Keep their spacing and put the first
 * one mid-request, so the timeline's backend lane lines up with its request.
 */
function anchorServerLogs(logs, requestStartMs, requestDurationMs) {
  if (!logs?.length) return null;
  const first = Math.min(...logs.map((l) => l.timestamp));
  const at = requestStartMs + Math.round((requestDurationMs ?? 0) / 2);
  return logs.map((l) => ({ ...l, timestamp: at + (l.timestamp - first) }));
}

/** The draws the request jitter of one execution takes in a project whose tests all have a test model. */
const MODELED_NETWORK_DRAWS = { 1: 4, 2: 4, 3: 4, 4: 3 };

/** Themed network requests for one case (jittered durations; story overrides on failures). */
function buildNetwork(proj, storyEntry) {
  if (!proj.network) {
    for (let k = 0; k < MODELED_NETWORK_DRAWS[proj.id]; k++) rng();
    return [];
  }
  const base = proj.network.map((req) => ({
    ...req,
    duration: Math.max(8, Math.round(req.duration * (0.75 + rng() * 0.5))),
  }));
  const overrides = storyEntry?.story.evidence.failingNetwork ?? [];
  for (const over of overrides) {
    const idx = base.findIndex((r) => r.method === over.method && r.url === over.url);
    if (idx >= 0) base[idx] = { ...over };
    else base.push({ ...over });
  }
  return base.map((req) => ({ ...req, serverTraces: buildServerTraces(req) }));
}

/** A value in [0, 1) that scatters with `a` and `b`, the same for the same pair. */
function jitterOf(a, b) {
  const h = Math.imul(a ^ Math.imul(b + 0x9e37, 0x85ebca6b), 0xc2b2ae35);
  return ((h ^ (h >>> 15)) >>> 0) / 2 ** 32;
}

/** The index of the model step a failing case stops at, -1 for a passing one or a test outside the model. */
const failingStepIndex = (proj, title, storyEntry) =>
  storyEntry ? testModelStepIndex(proj.id, title, storyEntry.failingCase.call.location) : -1;

/**
 * The requests one execution of run `runId` makes, at `runOrigin`. A web-dashboard test makes the requests of its Test
 * Map journey, plus the requests its failure story adds, with server spans only from the backend that records them;
 * any other test makes the requests of its test model up to the step it fails at, each a little faster or slower from
 * run to run, a failure story's own taking the place of the model's same request. Each execution draws the themed
 * list's jitter, whichever list it makes.
 */
function executionRequests(proj, storyEntry, title, runOrigin, runId) {
  const themed = buildNetwork(proj, storyEntry);
  const story = storyEntry?.story.evidence.failingNetwork ?? [];
  const same = (a) => (b) => a.method === b.method && a.url === b.url;
  if (proj.id === WEB_DASHBOARD_PROJECT_ID) {
    const journey = webDashboardRequests(title);
    const fromStory = themed
      .filter((req) => story.some(same(req)))
      .map((req) => (webDashboardRecordsSpans(req.method, req.url) ? req : { ...req, serverTraces: null }));
    return [...journey, ...fromStory];
  }
  const model = testModelRequests(proj.id, title, runOrigin, failingStepIndex(proj, title, storyEntry))?.map(
    (req, i) => ({ ...req, duration: Math.round(req.duration * (0.8 + jitterOf(runId, i) * 0.4)) }),
  );
  if (!model) return themed;
  const own = model.map((req) => story.find(same(req)) ?? req);
  const added = story.filter((o) => !model.some(same(o)));
  return [...own, ...added].map((req) => ({ ...req, serverTraces: buildServerTraces(req) }));
}

/**
 * Synthesize a small server-side span tree for a captured request so the demo
 * shows the X-Piwi-Trace waterfall. Pure arithmetic (no rng) to keep the seed
 * reproducible; span ids are scoped per request. Returns null for static assets.
 */
function buildServerTraces(req) {
  const rt = req.resourceType;
  if (rt && !['fetch', 'xhr', 'document', 'other'].includes(rt)) return null;
  const dur = Math.max(4, Math.round(req.duration ?? 20));
  const status = req.status ?? 200;
  const isErr = status >= 500;
  let path;
  try {
    path = new URL(req.url).pathname;
  } catch {
    path = req.url;
  }
  const spans = [
    {
      id: 'root',
      name: `${req.method} ${path}`,
      kind: 'server',
      startMs: 0,
      durMs: dur,
      status: isErr ? 'error' : 'ok',
      attrs: { 'http.method': req.method, 'http.route': path, 'http.status_code': status },
    },
  ];
  const isApi = !rt || rt === 'fetch' || rt === 'xhr';
  if (isApi && dur >= 12) {
    const leaf = path.split('/').filter(Boolean).slice(-1)[0] || 'rows';
    spans.push({
      id: 'db',
      parentId: 'root',
      name: `SELECT ${leaf}`,
      kind: 'db',
      startMs: Math.round(dur * 0.12),
      durMs: Math.round(dur * 0.4),
    });
  }
  if (isErr) {
    spans.push({
      id: 'handler',
      parentId: 'root',
      name: 'unhandled exception',
      kind: 'internal',
      startMs: Math.round(dur * 0.75),
      durMs: Math.max(2, Math.round(dur * 0.2)),
      status: 'error',
    });
  }
  return spans;
}

/** Themed web vitals of the first page a test opens, at `runOrigin`; failing pages render slower. */
function buildWebVitals(proj, failing, title, runOrigin) {
  if (!proj.webVitals) return null;
  const slow = failing ? 1.6 : 1;
  const firstPage = testModelPages(proj.id, title)?.[0];
  const url = firstPage ? `${runOrigin}${firstPage}` : (proj.pageState?.url ?? proj.baseUrl ?? 'https://example.com/');
  return {
    navigation: {
      url,
      ttfb: Math.round((90 + rng() * 120) * slow),
      domInteractive: Math.round((700 + rng() * 600) * slow),
      domContentLoaded: Math.round((1000 + rng() * 800) * slow),
      loadComplete: Math.round((1500 + rng() * 1000) * slow),
    },
    paint: {
      firstPaint: Math.round((600 + rng() * 400) * slow),
      firstContentfulPaint: Math.round((800 + rng() * 500) * slow),
    },
    vitals: {
      lcp: Math.round((1200 + rng() * 1400) * slow),
      cls: Math.round(rng() * 0.2 * 10000) / 10000,
      // INP is frequently absent in short tests — mirror that in the seed.
      inp: rng() < 0.6 ? Math.round(80 + rng() * 250) : null,
    },
  };
}

/**
 * Themed page state; failing stories may drop localStorage keys (e.g. an
 * unresolved quote) and say what the page was doing (a focused field).
 */
function buildPageState(proj, storyEntry, title, runOrigin) {
  if (!proj.pageState) return null;
  const drop = new Set(storyEntry?.story.evidence.pageStateDropKeys ?? []);
  // A test ends on the last page of its Test Map journey or of its test model it reached, its cookies set on that
  // page's host.
  const lastPage = testModelPages(proj.id, title, failingStepIndex(proj, title, storyEntry))?.at(-1);
  const finalPage =
    proj.id === WEB_DASHBOARD_PROJECT_ID ? webDashboardFinalPage(title) : lastPage ? `${runOrigin}${lastPage}` : null;
  const host = lastPage ? new URL(runOrigin).hostname : null;
  return {
    url: finalPage ?? proj.pageState.url,
    hash: null,
    historyState: null,
    localStorage: proj.pageState.localStorage.filter((e) => !drop.has(e.key)),
    sessionStorage: proj.pageState.sessionStorage,
    cookies: host
      ? proj.pageState.cookies.map((c) => ({ ...c, domain: host === 'localhost' ? host : `.${host}` }))
      : proj.pageState.cookies,
    ...storyEntry?.story.evidence.pageInteraction,
  };
}

// Serial-group cascade: in one checkout run the first cart test fails, the cart
// service answering its Add to cart with a 503, and the serial `Cart` describe
// skips the rest — the tests it blocked link back to it. It rides a run where
// no story fails a cart test, and draws nothing from the rng.
const CASCADE_BLOCKER_LOCATION = 'tests/checkout/cart.spec.ts:4:3';
/** The assertion the blocker fails at: the last step of its test model. */
const CASCADE_BLOCKER_CALL = testModelSteps(1, 'should add item to cart', '').at(-1).location;
const CASCADE_BLOCKER_TIMEOUT_MS = 5000;
const CASCADE_BLOCKER_ERROR = buildWebAssertionError({
  matcher: 'expect(locator).toHaveText(expected)',
  locator: "getByTestId('cart-count')",
  expected: '"1"',
  received: '"0"',
  timeoutMs: 5000,
  callLog: [
    'Expect "toHaveText" with timeout 5000ms',
    "waiting for getByTestId('cart-count')",
    '  9 × locator resolved to <span data-testid="cart-count">0</span>',
    '    - unexpected value "0"',
  ],
  frames: [
    {
      file: 'tests/checkout/cart.spec.ts',
      line: Number(CASCADE_BLOCKER_CALL.split(':')[1]),
      column: Number(CASCADE_BLOCKER_CALL.split(':')[2]),
    },
  ],
});
const CASCADE_BLOCKED_TITLES = [
  'should remove item from cart',
  'should update item quantity',
  'should apply discount code',
  'should display cart total correctly',
];

/** The test timeout a story's error reports for a case, in ms; null when its error is no test timeout. */
function storyTestTimeoutOf(caseId) {
  const call = storyByCaseId.get(caseId)?.failingCase.call;
  return call?.timeout === 'test' ? call.timeoutMs : null;
}

/**
 * Effective per-test timeout (ms), stable per test case across runs. Most tests
 * keep a healthy 20s budget that timeout-hygiene never flags (its headroom
 * stays under the 20s floor); the designated slow case keeps a tripled 90s
 * budget it no longer needs, and one non-slow case per project is deliberately
 * oversized at 120s — so the demo shows both opportunity kinds (stale
 * test.slow() and oversized-timeout). A case whose story error is a test
 * timeout keeps the timeout that error reports, and one whose failing call
 * timed out on its own gets a test timeout that leaves room for it.
 */
function caseTimeoutOf(caseId, isSlowCase, oversizedCaseId) {
  const reported = storyTestTimeoutOf(caseId);
  if (reported) return reported;
  const base = isSlowCase ? 90000 : caseId === oversizedCaseId ? 120000 : 20000;
  const callTimeout = storyByCaseId.get(caseId)?.failingCase.call.timeoutMs ?? 0;
  return callTimeout >= base ? 2 * callTimeout : base;
}

for (const proj of DEMO_PROJECTS) {
  const cfg = PROJECT_CONFIGS[proj.id];
  const caseIds = caseIdsByProject[proj.id];
  const commits = SCM_REPOS[proj.id].commits;
  // Newest runs use the newest commits: run index i (0 = newest) maps onto the
  // commit list in windows, so a story starts failing exactly when its suspect
  // commit lands and "What changed" genuinely correlates.
  const schedule = SCHEDULES[proj.id];
  const numRuns = schedule.length;
  // A newest commit that names its `newestRuns` takes that many of the newest runs from the window of the one before.
  const headCommits = commits.filter((c, k) => commits.slice(0, k + 1).every((h) => h.newestRuns));
  const headRuns = headCommits.reduce((n, c) => n + c.newestRuns, 0);
  const commitWindow = Math.ceil(numRuns / (commits.length - headCommits.length));
  // The head commits take their runs from the window of the commit after them, which keeps at least one.
  if (headRuns >= commitWindow) throw new Error(`Project ${proj.id}: its head commits take every run of the next one`);
  const commitIdxForRun = (i) => {
    if (i < headRuns) {
      let end = 0;
      return headCommits.findIndex((c) => i < (end += c.newestRuns));
    }
    return headCommits.length + Math.min(Math.floor(i / commitWindow), commits.length - headCommits.length - 1);
  };

  const projectStories = FAILURE_STORIES.filter((s) => s.projectId === proj.id);
  const flakyCaseId = FLAKY_CASES[proj.id]
    ? caseIdByKey.get(
        `${proj.id}\x00${proj.cases.find((c) => c.title === FLAKY_CASES[proj.id].title)?.file}\x00${FLAKY_CASES[proj.id].title}`,
      )
    : null;
  // The project's oversized case: its second case, or the next one whose
  // timeout no story error reports.
  const oversizedCaseId = caseIds.find((id, k) => k >= 1 && id !== flakyCaseId && !storyTestTimeoutOf(id));

  // The Playwright projects run `i` runs: every configured one, the rolled-out config in place of the one it replaces
  // on the newest runs.
  const browsersForRun = (i) => {
    const { rollout } = proj;
    if (!rollout) return proj.browsers;
    return proj.browsers.flatMap((browser, k) => {
      if (k === rollout.browser) return [];
      return k === rollout.replaces && i < rollout.newestRuns ? [proj.browsers[rollout.browser]] : [browser];
    });
  };
  // A test's tags, by its place in the project.
  const tagsOf = (caseId) => demoTags(caseById.get(caseId).file, caseIds.indexOf(caseId));
  // The run's grep: `@smoke` on a smoke run, the project's on a partial push run, none on a full run.
  const grepForRun = (i) => {
    const event = schedule[i];
    if (event.kind === 'smoke') return '@smoke';
    return event.kind === 'push' && i % 5 === 4 ? RUN_GREPS[proj.id] : null;
  };
  // The executions of run `i`: each project runs every test the run's grep selects, the projects one after another.
  const executionsForRun = (i) => {
    const grep = grepForRun(i);
    return browsersForRun(i).flatMap((browser) =>
      caseIds
        .filter((id) => !grep || grepSelects(grep, proj, browser, caseById.get(id), tagsOf(id)))
        .map((caseId) => ({ caseId, browser })),
    );
  };
  // Whether a story fails in a project: one whose browser profile its firing names, else every one.
  const storyFailsIn = (story, browser) =>
    !story.firing.requiresColorScheme || browser.colorScheme === story.firing.requiresColorScheme;
  const storyCaseIds = (story) =>
    new Set(story.failingCases.map((fc) => caseIdByKey.get(`${proj.id}\x00${story.specFile}\x00${fc.title}`)));

  // Decide which stories fire on which runs (deterministic). A story is
  // eligible once its suspect commit has landed, on runs that run one of its
  // tests in a project it fails in; it always fires on the first eligible run
  // (the regression's first appearance), then keeps firing with its configured
  // chance.
  const eligible = (story, i) => {
    const suspectIdx = commits.findIndex((c) => c.sha === story.suspectSha);
    if (suspectIdx === -1 || commitIdxForRun(i) > suspectIdx) return false;
    const own = storyCaseIds(story);
    return executionsForRun(i).some((e) => own.has(e.caseId) && storyFailsIn(story, e.browser));
  };
  const firingByRun = new Map(); // runIndex → story[]
  rng = partRng(proj.id, 0xf12e);
  for (const story of projectStories) {
    const fixQuiet = CLUSTER_FIXES[story.clusterId]?.quiet;
    const [quietFrom, quietTo] = fixQuiet ?? [0, 0];
    const quiet = (i) => i >= quietFrom && i < quietTo;
    // The story fails on the run before its quiet runs, so a fix can land on the first of them, and a regression fails
    // again on the run after them.
    const forced = new Set(fixQuiet ? [quietTo, ...(quietFrom > 0 ? [quietFrom - 1] : [])] : []);
    // A story that names its runs fires on exactly those, with no draw.
    if (story.firing.runs) {
      for (const i of story.firing.runs) {
        if (!firingByRun.has(i)) firingByRun.set(i, []);
        firingByRun.get(i).push(story);
      }
      continue;
    }
    const eligibleRuns = [];
    for (let i = 0; i < numRuns; i++) if (!quiet(i) && eligible(story, i)) eligibleRuns.push(i);
    const oldestEligible = eligibleRuns[eligibleRuns.length - 1];
    for (const i of eligibleRuns) {
      if (i === oldestEligible || forced.has(i) || rng() < story.firing.chance) {
        if (!firingByRun.has(i)) firingByRun.set(i, []);
        firingByRun.get(i).push(story);
      }
    }
  }

  for (let i = 0; i < numRuns; i++) {
    // Runs go from newest (i=0) to oldest (i=numRuns-1)
    const event = schedule[i];
    rng = partRng(proj.id, i + 1);
    const startMs = event.startMs;
    // A smoke run runs the project's @smoke test alone, a partial push run the tests its grep selects.
    const executions = executionsForRun(i);
    const startTime = Math.floor(startMs / 1000);
    const duration = Math.round(cfg.baseDuration + (rng() - 0.5) * 0.2 * cfg.baseDuration);
    const avgTestDuration = Math.round(cfg.baseAvg + (rng() - 0.5) * 0.15 * cfg.baseAvg);
    const p90TestDuration = Math.round(cfg.baseP90 + (rng() - 0.5) * 0.15 * cfg.baseP90);
    const commit = commits[commitIdxForRun(i)];

    // The executions each firing story fails: its tests, in the projects it fails in.
    const firingStories = firingByRun.get(i) ?? [];
    const failing = new Set();
    for (const story of firingStories) {
      const own = storyCaseIds(story);
      for (const e of executions) if (own.has(e.caseId) && storyFailsIn(story, e.browser)) failing.add(e);
    }

    let status = failing.size > 0 ? 'failed' : 'passed';
    // A failure that cuts the suite short: the last (non-failing) executions never run and the run is interrupted. The
    // serial cascade (a `previous-failure`, with a `blocked_by`) is stitched in by a post-processing pass so it can't
    // perturb this loop's rng stream.
    const didNotRun = new Set();
    if (failing.size > 0 && cfg.interrupted.includes(i)) {
      status = 'interrupted';
      for (let j = executions.length - 1; j >= 0 && didNotRun.size < 3; j--) {
        if (!failing.has(executions[j])) didNotRun.add(executions[j]);
      }
    }

    // The run's flaky result: its flaky test in one of its projects, a different one from run to run.
    const flakyCandidates = executions.filter((e) => e.caseId === flakyCaseId);
    const flakyExecution = flakyCandidates[i % Math.max(1, flakyCandidates.length)];
    const flakyThisRun =
      status !== 'interrupted' &&
      i >= (FLAKY_CASES[proj.id]?.quietRuns ?? 0) &&
      flakyExecution !== undefined &&
      !failing.has(flakyExecution) &&
      rng() < cfg.flakyRate;
    const flakyTests = flakyThisRun ? 1 : 0;
    const failedTests = failing.size;
    const didNotRunTests = didNotRun.size;
    const passedTests = executions.length - failedTests - didNotRunTests;

    // A main run tests the project's environment; a smoke run, Production.
    const environment = event.kind === 'smoke' ? 'production' : cfg.environment;
    // The origin the run's Playwright projects test (`use.baseURL`), from its environment.
    const runOrigin = projectOrigin(proj.id, environment) ?? proj.baseUrl;
    if (PROJECT_ORIGINS[proj.id]) RUN_BASE_URLS.set(runId, runOrigin);
    RUN_EVENTS.set(runId, event);
    // A push run on a branch's few files is a partial run with its grep (`RUN_GREPS`); a smoke run runs the @smoke test.
    const grep = grepForRun(i);
    // Every run comes from the Jenkins job a re-run of its failures goes to.
    const job = rerunActionOf(proj.id, environment).target.fields.job;
    const metadata = {
      ci: {
        provider: 'Jenkins',
        // Numbered with the rest of the job's builds in `numberJobBuilds`.
        buildNumber: null,
        jobName: job,
        buildUrl: null,
      },
      scm: {
        commit: commit.sha,
        branch: commit.branch,
        author: commit.author,
        commitMessage: commit.message,
      },
      // One run that came in over the ingest caps through the batch upload,
      // so the run page shows what ingest left out.
      ...(proj.id === 1 && i === 3
        ? {
            ingestHealth: {
              stepsDropped: 1240,
              consoleEntriesDropped: 312,
              submitFallback: { path: 'upload', reason: 'finish-failed' },
            },
          }
        : {}),
      // One run whose files the storage quota refused, so the run page says
      // how many were not kept.
      ...(proj.id === 1 && i === 4 ? { ingestHealth: { tracesNotKept: 3, attachmentsNotKept: 12 } } : {}),
      // One run whose suite declared more tags than a test keeps, so the run
      // page names the tests whose tags were cut (`metadata.tagsTruncated`).
      ...(proj.id === 1 && i === 5 ? { tagsTruncated: demoTagsTruncated(caseIds.slice(0, 2)) } : {}),
    };

    TEST_RUNS.push({
      id: runId,
      project_id: proj.id,
      status,
      start_time: startTime,
      // The run's duration, average and p90 are computed from its executions once they are final.
      duration,
      total_tests: executions.length,
      passed_tests: passedTests,
      failed_tests: failedTests,
      skipped_tests: 0,
      did_not_run_tests: didNotRunTests,
      flaky_tests: flakyTests,
      avg_test_duration: avgTestDuration,
      p90_test_duration: p90TestDuration,
      environment,
      branch: commit.branch && commit.branch !== 'HEAD' ? commit.branch : null,
      label: event.release ? `${event.release} release` : null,
      metadata,
      // `runOrigin(metadata)`: the metadata carries a CI record.
      origin: 'ci',
      // `runCommit(metadata)`.
      commit_sha: commit.sha,
      stream_token: null,
      instance_id: null,
      playwright_version: DEMO_PLAYWRIGHT_VERSION,
      reporter_version: DEMO_PIWI_VERSION,
      is_full_run: grep ? 0 : 1,
      filter_details: grep ? JSON.stringify({ grep }) : null,
      ...keepColumnsFor(proj.id, i, startTime),
      created_at: startTime,
      updated_at: startTime + Math.floor(duration / 1000),
    });

    // Add an HTML report for the first few runs of each project
    if (i < 3) {
      REPORTS.push({
        id: reportId++,
        test_run_id: runId,
        type: 'report',
        subtype: 'html',
        label: 'HTML Report',
        path: `reports/${proj.id}/${runId}/index.html`,
        size: Math.floor(rng() * 500000) + 100000,
        created_at: startTime,
      });
    }

    // Per-worker virtual clock (ms since run start). Tests run back-to-back on
    // their assigned worker, so timeline rows are dense rather than gappy.
    const runStartMs = startTime * 1000;
    const workerCursorMs = new Array(SEED_WORKER_COUNT).fill(0);
    // The suite-level hooks each worker ran, as the reporter sends them (`setupSteps`).
    const setupSteps = [];
    // The worker each serial group of a modeled project runs on: all its tests, in order, on the worker of its first.
    const serialWorkers = new Map();

    for (let j = 0; j < executions.length; j++) {
      const execution = executions[j];
      const { caseId, browser } = execution;
      // The test's place in its project, which its tags, locks and metadata follow.
      const caseIndex = caseIds.indexOf(caseId);
      const caseDef = caseById.get(caseId);
      const isFailedCase = failing.has(execution);
      const isDidNotRunCase = didNotRun.has(execution);
      const isFlakyCase = flakyThisRun && execution === flakyExecution;

      const storyEntry = isFailedCase ? storyByCaseId.get(caseId) : null;
      const story = storyEntry?.story ?? null;
      const noPage = Boolean(story?.evidence.noPageArtifacts);
      // The story behind this case regardless of pass/fail — passing executions
      // seed its green ARIA baseline so a later failure has a page to diff against.
      const storyForCase = storyByCaseId.get(caseId)?.story ?? null;

      const caseStatus = isFailedCase ? 'failed' : isDidNotRunCase ? 'didnotrun' : 'passed';
      // A test runs for its usual share of the project's average, from its model.
      const durationFactor = testModelDurationFactor(proj.id, caseDef.title);
      const drawnDuration = isDidNotRunCase
        ? 0
        : Math.max(500, Math.round((avgTestDuration + (rng() - 0.5) * 0.3 * avgTestDuration) * durationFactor));

      const serial = proj.suites?.[caseDef.file]?.mode === 'serial';
      const serialKey = `${browser.projectName}\x00${caseDef.file}`;
      if (serial && !serialWorkers.has(serialKey)) serialWorkers.set(serialKey, j % SEED_WORKER_COUNT);
      const workerIndex = serial ? serialWorkers.get(serialKey) : j % SEED_WORKER_COUNT;
      // A worker runs a spec's beforeAll hook once, before the first of its tests it picks up: each project's
      // tests run in workers of their own, so a lane runs the hook again for the next project.
      const hook = SUITE_HOOKS[caseDef.file];
      const hookRan = setupSteps.some(
        (step) =>
          step.workerIndex === workerIndex &&
          step.projectName === browser.projectName &&
          step.location === hook?.location,
      );
      if (hook && !isDidNotRunCase && !hookRan) {
        const duration = hook.ms + ((j * 37) % 60);
        setupSteps.push({
          title: hook.title,
          category: 'hook',
          startedAt: runStartMs + workerCursorMs[workerIndex],
          duration,
          status: 'passed',
          location: hook.location,
          workerIndex,
          projectName: browser.projectName,
        });
        workerCursorMs[workerIndex] += duration + SEED_WORKER_GAP_MS;
      }
      const caseStartMs = runStartMs + workerCursorMs[workerIndex];

      // A failing case runs its story: its steps end on the call its error
      // names, and its duration follows that error.
      const failure = isFailedCase
        ? storyFailureLayout(
            stepsProjectFor(proj, caseDef.title, storyEntry.failingCase, runOrigin),
            storyEntry.failingCase,
            drawnDuration,
            avgTestDuration * durationFactor,
            caseStartMs,
          )
        : null;
      const caseDuration = failure ? failure.durationMs : drawnDuration;

      if (story) {
        const stats = clusterStats[story.clusterId];
        stats.occurrences++;
        // Runs are generated newest-first, so the last write wins for "first".
        if (stats.lastRunId === null) {
          stats.lastRunId = runId;
          stats.lastStartMs = startMs;
        }
        stats.firstRunId = runId;
        stats.firstStartMs = startMs;
        // Several cases in the same run share a cluster; record the run once.
        if (stats.failedRuns[stats.failedRuns.length - 1]?.runId !== runId) {
          stats.failedRuns.push({ runId, startMs });
        }
      }

      // A test that did not run reports no steps, start time or worker.
      const steps =
        failure?.steps ??
        (isDidNotRunCase
          ? []
          : buildSteps(stepsProjectFor(proj, caseDef.title, null, runOrigin), caseDuration, caseStartMs));
      // Where the story puts its own requests, console entries and dialog.
      const evidenceTimes = failure ? storyEvidenceTimes(story, failure.step) : null;
      const slowestStep = steps.length > 0 ? steps.reduce((a, b) => (a.duration > b.duration ? a : b)) : null;

      // Test annotations — the designated slow case is always marked slow (so
      // timeout hygiene can surface it as a stale test.slow() once its durations
      // no longer justify the tripled budget), and one checkout case carries a
      // smoke marker.
      let testAnnotations = null;
      if (flakyCaseId && caseId === flakyCaseId) {
        testAnnotations = [{ type: 'slow' }];
      } else if (proj.id === 1 && caseIndex === 0) {
        testAnnotations = [{ type: 'smoke' }];
      }

      // Timeline step events: every executed case shows hooks/fixtures/waits;
      // ~1/3 of long-enough cases also carry an explicit wasted `Wait for timeout`,
      // except a case running its authored steps, which never sleeps, and a test
      // with no page.
      // Did-not-run cases never executed, so they have no step events.
      const waitHeavy =
        !isDidNotRunCase && !failure?.beforeHooks && caseDuration >= 1500 && caseIndex % 3 === 0 && !!browser.viewport;
      const { stepEvents, wastedMs } = isDidNotRunCase
        ? { stepEvents: null, wastedMs: 0 }
        : buildSeedStepEvents(
            caseStartMs,
            caseDuration,
            `${caseDef.file}:${caseDef.declLine}:${caseDef.declColumn}`,
            waitHeavy,
            failure?.beforeHooks,
            !browser.viewport,
          );

      // Themed browser console. Failing cases carry only what the story says a
      // real browser would log (never an echo of the Playwright error); some
      // passing cases carry the project's benign noise.
      let consoleLogs = null;
      if (isFailedCase && story?.evidence.consoleOnFail && !noPage) {
        consoleLogs = story.evidence.consoleOnFail.map((entry, idx) => ({
          type: entry.type,
          text: entry.text,
          timestamp: caseStartMs + evidenceTimes.console[idx],
          location: entry.location,
        }));
      } else if (!isFailedCase && !isDidNotRunCase && proj.consolePassing && rng() < 0.3) {
        // The lines of the pages the test opens, each logged once its page has loaded (`pageStep`: timed below, once
        // the page's requests are placed).
        const visits = testModelPageVisits(proj.id, caseDef.title) ?? [];
        const entries = proj.consolePassing.flatMap((entry) => {
          if (entry.pages) {
            const visit = visits.find((v) => entry.pages.includes(v.path));
            return visit ? [{ entry, step: visit.step }] : [];
          }
          if (!entry.text.includes('{path}')) return [{ entry, step: null }];
          return visits.map((visit) => ({
            entry: { ...entry, text: entry.text.replace('{path}', visit.path) },
            step: visit.step,
          }));
        });
        consoleLogs = entries.length
          ? entries.map(({ entry, step }, idx) => ({
              type: entry.type,
              text: entry.text,
              timestamp: caseStartMs + 200 + idx * 60,
              location:
                entry.location && proj.baseUrl ? entry.location.replace(proj.baseUrl, runOrigin) : entry.location,
              ...(step === null ? {} : { pageStep: step }),
            }))
          : null;
      }
      // A web-dashboard test's own console lines, on every passing execution, after the draw above.
      const ownConsole =
        !isFailedCase && !isDidNotRunCase && proj.id === WEB_DASHBOARD_PROJECT_ID
          ? webDashboardPassingConsole(caseDef.title)
          : null;
      if (ownConsole) {
        consoleLogs = [
          ...(consoleLogs ?? []),
          ...ownConsole.map((entry, idx) => ({ ...entry, timestamp: caseStartMs + 400 + idx * 60 })),
        ];
      }

      // A dialog left open at the failure moment, when the story carries one —
      // closes just before the failure so it lands in the failure window.
      const dialogs =
        isFailedCase && !noPage && story?.evidence.dialogOnFail
          ? [{ ...story.evidence.dialogOnFail, closedAt: caseStartMs + evidenceTimes.dialogClosedAt }]
          : null;

      const isSlowCase = Boolean(flakyCaseId) && caseId === flakyCaseId;
      const caseTimeout = caseTimeoutOf(caseId, isSlowCase, oversizedCaseId);

      const trcIdVal = trcId++;
      TEST_RUNS_CASES.push({
        id: trcIdVal,
        test_run_id: runId,
        test_case_id: caseId,
        status: caseStatus,
        duration: caseDuration,
        timeout: caseTimeout,
        error: isFailedCase ? storyEntry.failingCase.error : null,
        failure_cluster_id: story?.clusterId ?? null,
        retries: isFlakyCase ? 1 : 0,
        // A flaky case has one failed attempt before the passing final one; a
        // plain case has a single attempt; a test the run never reached has
        // none. Mirrors what the reporter collects.
        attempts: isDidNotRunCase
          ? null
          : JSON.stringify(
              isFlakyCase
                ? [
                    { retry: 0, status: 'failed', duration: Math.round(caseDuration / 2), startedAt: caseStartMs },
                    { retry: 1, status: 'passed', duration: caseDuration, startedAt: caseStartMs + caseDuration },
                  ]
                : [{ retry: 0, status: caseStatus, duration: caseDuration, startedAt: caseStartMs }],
            ),
        // Regression/new-flaky signals are computed after generation from the
        // actual per-case history (see below), like the server does.
        is_new_regression: 0,
        is_new_flaky: 0,
        line: caseDef.declLine,
        column: caseDef.declColumn,
        browser,
        browser_name: browser.projectName ?? null,
        test_annotations: testAnnotations,
        tags: JSON.stringify(tagsOf(caseId)),
        locks: JSON.stringify(demoLocks(caseDef.file, caseIndex)),
        test_meta: demoTestMeta(caseDef.file, caseIndex),
        steps,
        locator_pages_payload_id:
          steps.length > 0
            ? locatorPagesPayloadId(
                stepsProjectFor(proj, caseDef.title, isFailedCase ? storyEntry.failingCase : null, runOrigin),
                runOrigin,
              )
            : null,
        step_events: stepEvents,
        wasted_time_ms: wastedMs,
        slowest_step: slowestStep?.title ?? null,
        slowest_step_duration: slowestStep?.duration ?? null,
        web_vitals: isDidNotRunCase || noPage ? null : buildWebVitals(proj, isFailedCase, caseDef.title, runOrigin),
        page_state: isDidNotRunCase || noPage ? null : buildPageState(proj, storyEntry, caseDef.title, runOrigin),
        ai_usage: isDidNotRunCase || noPage ? null : await buildAiUsage(caseDef),
        console_logs: consoleLogs,
        dialogs,
        aria_snapshot:
          isFailedCase && !noPage
            ? story?.aria
            : !isDidNotRunCase && !isFailedCase
              ? (storyForCase?.baselineAria ?? null)
              : null,
        test_source: isFailedCase ? buildTestSource(story, storyEntry.failingCase, caseDef.declLine) : null,
        test_source_frames: isFailedCase ? buildSourceFrames(storyEntry.failingCase) : null,
        worker_index: isDidNotRunCase ? null : workerIndex,
        started_at: isDidNotRunCase ? null : caseStartMs,
        did_not_run_reason: isDidNotRunCase ? 'max-failures' : null,
        blocked_by: null,
        created_at: caseStartMs,
      });

      // Advance this worker's clock so the next test it picks up runs after it.
      workerCursorMs[workerIndex] += caseDuration + SEED_WORKER_GAP_MS;

      if (!isDidNotRunCase) {
        // A request of a test model fires once the step that makes it starts,
        // after the step's earlier requests; any other fires one after another
        // from shortly after the test starts. A failing case's own requests sit
        // where its story puts them, around the failing step, and the requests
        // the failure stops short of never go out.
        const storyRequests = isFailedCase ? (story.evidence.failingNetwork ?? []) : [];
        const unreached = isFailedCase ? (story.evidence.unreachedNetwork ?? []) : [];
        const storyIndex = (req) => storyRequests.findIndex((o) => o.method === req.method && o.url === req.url);
        const stepStarts = modelStepStarts(proj.id, caseDef.title, steps);
        const stepCursors = new Map();
        // When the page each step opens had loaded: its document's answer.
        const pageLoaded = new Map();
        let requestStartMs = caseStartMs + SEED_FIRST_REQUEST_OFFSET_MS;
        for (const req of executionRequests(proj, storyEntry, caseDef.title, runOrigin, runId)) {
          if (unreached.some((o) => o.method === req.method && o.url === req.url)) continue;
          const own = storyIndex(req);
          const stepStart = req.step === undefined ? null : (stepStarts?.[req.step] ?? null);
          let startTime;
          if (own >= 0) {
            startTime = Math.max(caseStartMs + SEED_FIRST_REQUEST_OFFSET_MS, caseStartMs + evidenceTimes.requests[own]);
          } else if (stepStart !== null) {
            startTime = stepCursors.get(req.step) ?? stepStart + SEED_STEP_REQUEST_OFFSET_MS;
            stepCursors.set(req.step, startTime + (req.duration ?? 0) + SEED_REQUEST_GAP_MS);
            if (req.resourceType === 'document' || !pageLoaded.has(req.step)) {
              pageLoaded.set(req.step, startTime + (req.duration ?? 0));
            }
          } else {
            startTime = requestStartMs;
            requestStartMs += (req.duration ?? 0) + SEED_REQUEST_GAP_MS;
          }
          // A request that would still be running when its test ended never went out.
          if (own < 0 && startTime + (req.duration ?? 0) > caseStartMs + caseDuration) continue;
          NETWORK_REQUESTS.push({
            id: nrId++,
            test_runs_case_id: trcIdVal,
            test_run_id: runId,
            method: req.method,
            url: req.url,
            normalized_url: req.normalizedUrl ?? seedNormalizeUrl(req.url),
            status: req.status,
            duration: req.duration ?? null,
            start_time: startTime,
            resource_type: req.resourceType ?? null,
            content_type:
              req.contentType !== undefined
                ? req.contentType
                : req.resourceType === 'document'
                  ? 'text/html'
                  : 'application/json',
            server_logs: anchorServerLogs(req.serverLogs, startTime, req.duration),
            server_traces: req.serverTraces ?? null,
          });
        }
        // A page's console lines come once it has loaded, in order.
        let lastLogged = 0;
        for (const entry of consoleLogs ?? []) {
          if (entry.pageStep !== undefined) {
            const loaded = pageLoaded.get(entry.pageStep) ?? stepStarts?.[entry.pageStep] ?? caseStartMs;
            entry.timestamp = Math.max(loaded + 20, lastLogged + 60);
            delete entry.pageStep;
          }
          lastLogged = entry.timestamp;
        }
      }
    }
    if (setupSteps.length > 0) TEST_RUNS.find((r) => r.id === runId).setup_steps = setupSteps;

    runId++;
  }
}
rng = baseRng;

/**
 * Turn an execution into a test its run never reached: no start, worker, steps or page evidence, `reason` why
 * (`previous-failure` in a serial group) and the declaration of the test that blocked it (`blockedBy`).
 */
function markDidNotRun(row, reason, blockedBy) {
  row.status = 'didnotrun';
  row.duration = 0;
  row.did_not_run_reason = reason;
  row.blocked_by = blockedBy;
  row.attempts = JSON.stringify([{ retry: 0, status: 'didnotrun', duration: 0, startedAt: null }]);
  row.started_at = null;
  row.worker_index = null;
  row.steps = [];
  row.locator_pages_payload_id = null;
  row.slowest_step = null;
  row.slowest_step_duration = null;
  row.dialogs = null;
  row.aria_snapshot = null;
  row.step_events = null;
  row.wasted_time_ms = 0;
  row.web_vitals = null;
  row.page_state = null;
  row.ai_usage = null;
  row.console_logs = null;
  row.test_source_frames = null;
}

// ── Serial-group cascade (post-processing, rng-free) ────────────────────────
// Rewrite the Chromium project of one story-free-cart checkout run so the first
// `Cart` test fails and the serial group skips the rest — each blocked test
// linking back (`blocked_by`) to the failure. Applied after generation so it
// can't perturb the deterministic rng stream the rest of the seed depends on.
{
  const cartKey = (title) => caseIdByKey.get(`1\x00tests/checkout/cart.spec.ts\x00${title}`);
  const blockerCaseId = cartKey('should add item to cart');
  const blockedCaseIds = CASCADE_BLOCKED_TITLES.map(cartKey);
  const cartCaseIds = new Set([blockerCaseId, ...blockedCaseIds]);

  // Project 1 runs, newest first — the newest run has the smallest id.
  const proj1RunIds = TEST_RUNS.filter((r) => r.project_id === 1)
    .map((r) => r.id)
    .sort((a, b) => a - b);

  for (const targetRunId of proj1RunIds) {
    const cartRows = TEST_RUNS_CASES.filter(
      (row) => row.test_run_id === targetRunId && row.browser_name === 'Chromium' && cartCaseIds.has(row.test_case_id),
    );
    // Only a run where every cart test cleanly passed can host the cascade.
    if (cartRows.length !== cartCaseIds.size) continue;
    if (!cartRows.every((row) => row.status === 'passed' && row.retries === 0)) continue;

    for (const row of cartRows) {
      if (row.test_case_id === blockerCaseId) {
        // The assertion waits out its timeout, and the tests after it on its worker start later.
        const expectStep = row.steps.at(-1);
        expectStep.duration = CASCADE_BLOCKER_TIMEOUT_MS;
        expectStep.failed = true;
        expectStep.error = { message: CASCADE_BLOCKER_ERROR.split('\n')[0] };
        const duration = expectStep.startTime + expectStep.duration + FAILURE_TEARDOWN_MS - row.started_at;
        const later = TEST_RUNS_CASES.filter(
          (other) =>
            other.test_run_id === targetRunId &&
            other.worker_index === row.worker_index &&
            other.started_at > row.started_at &&
            !cartCaseIds.has(other.test_case_id),
        );
        for (const other of later) shiftExecution(other, duration - row.duration);
        row.status = 'failed';
        row.error = CASCADE_BLOCKER_ERROR;
        row.duration = duration;
        if (row.step_events) {
          row.step_events = buildSeedStepEvents(
            row.started_at,
            duration,
            null,
            false,
            null,
            !row.browser?.viewport,
          ).stepEvents;
          row.wasted_time_ms = 0;
        }
        row.slowest_step = expectStep.title;
        row.slowest_step_duration = expectStep.duration;
        row.attempts = JSON.stringify([
          { retry: 0, status: 'failed', duration: row.duration, startedAt: row.started_at },
        ]);
        for (const nr of NETWORK_REQUESTS) {
          if (nr.test_runs_case_id !== row.id || nr.method !== 'POST' || !nr.url.endsWith('/api/cart/items')) continue;
          nr.status = 503;
          setRequestDuration(nr, nr.duration);
        }
      } else {
        markDidNotRun(row, 'previous-failure', CASCADE_BLOCKER_LOCATION);
      }
    }

    // Drop the network the blocked (never-run) tests would not have produced.
    const blockedTrcIds = new Set(cartRows.filter((row) => row.test_case_id !== blockerCaseId).map((row) => row.id));
    for (let k = NETWORK_REQUESTS.length - 1; k >= 0; k--) {
      if (blockedTrcIds.has(NETWORK_REQUESTS[k].test_runs_case_id)) NETWORK_REQUESTS.splice(k, 1);
    }

    // Reflect the new outcomes on the run's counters.
    const run = TEST_RUNS.find((r) => r.id === targetRunId);
    run.failed_tests += 1;
    run.did_not_run_tests += blockedCaseIds.length;
    run.passed_tests -= cartCaseIds.size;
    if (run.status === 'passed') run.status = 'failed';
    break;
  }
}

// ── Intentional skips (post-processing, rng-free) ───────────────────────────
// Two checkout tests show the two kinds of skip the status bars tell apart: the
// CVV test is switched off with `test.fixme()` in the newest runs, and the
// expired-card test skips itself with `test.skip(condition, reason)` on the
// environments that have no card sandbox. Only clean passes are rewritten, so no
// failure story, flaky retry or cascade is touched.
{
  const titleOf = new Map(TEST_CASES.filter((c) => c.project_id === 1).map((c) => [c.id, c.title]));

  // Project 1 runs, newest first — the newest run has the smallest id.
  const proj1Runs = TEST_RUNS.filter((r) => r.project_id === 1).sort((a, b) => a.id - b.id);
  const skippedTrcIds = new Set();
  for (const [index, run] of proj1Runs.entries()) {
    const annotationsFor = (caseId) => {
      const title = titleOf.get(caseId);
      return title ? checkoutSkipAnnotations(title, run.environment, index) : null;
    };
    for (const row of TEST_RUNS_CASES) {
      if (row.test_run_id !== run.id) continue;
      const annotations = annotationsFor(row.test_case_id);
      if (!annotations || row.status !== 'passed' || row.retries !== 0) continue;
      row.status = 'skipped';
      row.duration = 0;
      row.test_annotations = annotations;
      row.attempts = JSON.stringify([{ retry: 0, status: 'skipped', duration: 0, startedAt: row.started_at }]);
      // A skipped test ran no steps and produced no live evidence.
      row.steps = [];
      row.locator_pages_payload_id = null;
      row.slowest_step = null;
      row.slowest_step_duration = null;
      row.step_events = null;
      row.wasted_time_ms = 0;
      row.web_vitals = null;
      row.page_state = null;
      row.ai_usage = null;
      row.console_logs = null;
      row.dialogs = null;
      row.aria_snapshot = null;
      skippedTrcIds.add(row.id);
      run.passed_tests -= 1;
      run.skipped_tests += 1;
    }
  }
  for (let k = NETWORK_REQUESTS.length - 1; k >= 0; k--) {
    if (skippedTrcIds.has(NETWORK_REQUESTS[k].test_runs_case_id)) NETWORK_REQUESTS.splice(k, 1);
  }
}

// ── Flaky attempts (rng-free helpers) ───────────────────────────────────────

/** Set a seeded request's duration, and the server spans drawn from it. */
function setRequestDuration(nr, ms) {
  nr.duration = ms;
  nr.server_traces = buildServerTraces({
    method: nr.method,
    url: nr.url,
    status: nr.status,
    duration: ms,
    resourceType: nr.resource_type,
  });
}

/**
 * Split a flaky execution into its failed first attempt and the passing retry,
 * the way the reporter stores attempts: the failed attempt becomes its own row,
 * running the same steps at half the pace up to the call its error names, which
 * waits out the timeout the error gives, and the retry starts once it is over.
 * The failing step is the one at the error's `file:line`; an error that names
 * no step of the execution is a seed bug and throws.
 * The failed attempt makes the retry's `requests` the steps it reached make, at
 * half the pace. For each of `requests`, `failedMs` gives its duration on the
 * failed attempt, `lateMs` how long after the failing call gave up it answers
 * there, `failure` the error it ended with there when it never answered, and
 * `retryMs` its duration on the retry (undefined keeps it). Returns the failed
 * attempt's requests.
 */
function splitFlakyExecution(
  row,
  { error, requests, failedMs, lateMs = () => undefined, failure = () => undefined, retryMs },
) {
  const timeoutMs = Number(/Timeout:?\s+(\d+)ms/.exec(error)?.[1] ?? 0);
  const halved = (ms) => row.started_at + Math.round((ms - row.started_at) / 2);
  const failingAt = /at (\S+:\d+):\d+\s*$/.exec(error)?.[1];
  const stop = row.steps.findIndex((step) => fileLineOf(step.location) === failingAt);
  if (stop < 0) {
    throw new Error(
      `Flaky execution ${row.id}: no step of its model runs the call its error names (${failingAt ?? 'no location'})`,
    );
  }
  const failing = row.steps[stop];
  const failingStart = failing ? halved(failing.startTime) : row.started_at;
  const failingDuration = failing ? Math.max(Math.round(failing.duration / 2), timeoutMs) : timeoutMs;
  const failedDuration = Math.max(
    Math.round(row.duration / 2),
    failingStart - row.started_at + failingDuration + SEED_WORKER_GAP_MS,
  );
  // The requests of the steps after the failing call never went out.
  const unreachedFrom = row.steps[stop + 1]?.startTime ?? Infinity;
  const failedRow = {
    ...row,
    id: trcId++,
    status: 'failed',
    duration: failedDuration,
    error,
    failure_cluster_id: null,
    retries: 0,
    is_new_regression: 0,
    is_new_flaky: 0,
    console_logs: null,
    dialogs: null,
    aria_snapshot: null,
    web_vitals: null,
    steps: row.steps.slice(0, stop + 1).map((step, i) => ({
      ...step,
      startTime: halved(step.startTime),
      duration: i === stop ? failingDuration : Math.round(step.duration / 2),
      ...(i === stop ? { failed: true, error: { message: error.split('\n')[0] } } : {}),
    })),
    step_events: row.step_events
      ? buildSeedStepEvents(row.started_at, failedDuration, null, false, null, !row.browser?.viewport).stepEvents
      : null,
    wasted_time_ms: 0,
    created_at: row.started_at,
  };
  const slowest = failedRow.steps.reduce((a, b) => (b.duration > a.duration ? b : a), failedRow.steps[0]);
  failedRow.slowest_step = slowest?.title ?? null;
  failedRow.slowest_step_duration = slowest?.duration ?? null;
  TEST_RUNS_CASES.push(failedRow);
  const shift = failedDuration + SEED_WORKER_GAP_MS;
  const retryStart = row.started_at;
  row.started_at += shift;
  row.created_at = row.started_at;
  row.steps = row.steps.map((step) => ({ ...step, startTime: step.startTime + shift }));
  row.step_events = row.step_events?.map((e) => ({ ...e, startedAt: e.startedAt + shift })) ?? null;
  row.console_logs = row.console_logs?.map((e) => ({ ...e, timestamp: e.timestamp + shift })) ?? null;
  failedRow.attempts = JSON.stringify([
    { retry: 0, status: 'failed', duration: failedDuration, startedAt: failedRow.started_at },
  ]);
  row.attempts = JSON.stringify([
    { retry: 0, status: 'failed', duration: failedDuration, startedAt: failedRow.started_at },
    { retry: 1, status: 'passed', duration: row.duration, startedAt: row.started_at },
  ]);

  const copies = [];
  const answered = [];
  for (const nr of requests) {
    if (nr.start_time < unreachedFrom) {
      // A request that waited for another's answer still waits for it.
      const after = answered
        .filter(({ original }) => original.start_time + original.duration <= nr.start_time)
        .reduce((at, { copy }) => Math.max(at, copy.start_time + copy.duration + SEED_REQUEST_GAP_MS), 0);
      const start = Math.max(retryStart + Math.round((nr.start_time - retryStart) / 2), after);
      const copy = { ...nr, id: nrId++, test_runs_case_id: failedRow.id, start_time: start };
      const failed = failedMs(nr);
      if (failed != null) setRequestDuration(copy, failed);
      const late = lateMs(nr);
      if (late != null) setRequestDuration(copy, failingStart + failingDuration + late - start);
      const ended = failure(nr);
      if (ended != null) {
        copy.status = 0;
        copy.failure = ended;
        copy.content_type = null;
        copy.duration = Math.max(1, failingStart + failingDuration - start);
        copy.server_traces = null;
      }
      NETWORK_REQUESTS.push(copy);
      copies.push(copy);
      answered.push({ original: nr, copy });
    }
    nr.start_time += shift;
    const retry = retryMs(nr);
    if (retry != null) setRequestDuration(nr, retry);
  }
  return copies;
}

// ── Flake suspect (post-processing, rng-free) ───────────────────────────────
// The checkout project's flaky test fails when `GET /api/cart` is slow: the
// discount it asserts is read before the cart answers. Each of its flaky runs
// gets the failed first attempt as its own execution row, the way the
// reporter stores attempts, with the cart request slow on it; its passes keep
// the cart fast, bar a few slow ones that passed anyway. The flake profile
// then ranks "GET /api/cart slower" first, and the Attempts diff of each
// flaky run links its slower-request row to that suspect.
const FLAKE_SUSPECT_MIN_FLAKY_RUNS = 7;
/**
 * What the flake-lab experiment below needs from this block: the test, the cart's delay and a failure commit; and the
 * attempts of its newest flaky run, which keep a trace each.
 */
const FLAKE_DEMO = { caseId: null, failedCartMs: [], failureCommit: null, tracedAttempts: null };
const FLAKE_SUSPECT_SLOW_PASSES = 2;
{
  const flaky = FLAKY_CASES[1];
  const caseDef = DEMO_PROJECTS.find((p) => p.id === 1).cases.find((c) => c.title === flaky.title);
  const flakyCaseId = caseIdByKey.get(`1\x00${caseDef.file}\x00${flaky.title}`);
  FLAKE_DEMO.caseId = flakyCaseId;
  const isCart = (nr) => nr.method === 'GET' && /\/api\/cart$/.test(nr.url);

  // Project 1 runs, newest first — the newest run has the smallest id.
  const proj1Runs = TEST_RUNS.filter((r) => r.project_id === 1).sort((a, b) => a.id - b.id);
  // The test's executions in a run, one per Playwright project; the flaky one first.
  const rowsOf = (run) =>
    TEST_RUNS_CASES.filter((row) => row.test_run_id === run.id && row.test_case_id === flakyCaseId).sort(
      (a, b) => b.retries - a.retries || a.id - b.id,
    );

  // Enough flaky runs for a suspect: turn a clean pass of the newest runs with none flaky until there are.
  let flakyCount = proj1Runs.filter((run) => rowsOf(run).some((row) => row.retries === 1)).length;
  for (const [index, run] of proj1Runs.entries()) {
    if (flakyCount >= FLAKE_SUSPECT_MIN_FLAKY_RUNS) break;
    const rows = rowsOf(run);
    if (rows.some((row) => row.retries > 0)) continue;
    const clean = rows.filter((row) => row.status === 'passed' && row.retries === 0);
    const row = clean[index % Math.max(1, clean.length)];
    if (!row) continue;
    row.retries = 1;
    row.attempts = JSON.stringify([
      { retry: 0, status: 'failed', duration: Math.round(row.duration / 2), startedAt: row.started_at },
      { retry: 1, status: 'passed', duration: row.duration, startedAt: row.started_at + row.duration },
    ]);
    run.flaky_tests += 1;
    flakyCount++;
  }

  let slowPasses = 0;
  for (const [index, run] of proj1Runs.entries()) {
    for (const row of rowsOf(run)) {
      if (row.status !== 'passed') continue;
      const requests = NETWORK_REQUESTS.filter((nr) => nr.test_runs_case_id === row.id);
      if (row.retries !== 1) {
        // A clean pass: the cart answers fast, bar a few slow recalculations that answered before the assertion gave
        // up, so the test passed anyway.
        const slow = index % 5 === 3 && slowPasses < FLAKE_SUSPECT_SLOW_PASSES;
        if (slow) slowPasses++;
        const recalculated = requests.filter(isCart).at(-1);
        const assertion = row.steps.at(-1);
        for (const nr of requests) {
          if (!isCart(nr)) continue;
          const answeredBy = assertion.startTime + assertion.duration - 30 - nr.start_time;
          setRequestDuration(
            nr,
            slow && nr === recalculated ? Math.min(1800 + index * 10, answeredBy) : 60 + ((index * 37) % 140),
          );
        }
        continue;
      }

      // A flaky run: on the failed first attempt the cart recalculated after the coupon answered once the assertion had
      // given up; on the retry, the cart was fast.
      FLAKE_DEMO.failureCommit ??= run.metadata?.scm?.commit ?? null;
      const recalculated = requests.filter(isCart).at(-1);
      const failedRequests = splitFlakyExecution(row, {
        error: CHECKOUT_FLAKY_ERROR,
        requests,
        failedMs: () => undefined,
        lateMs: (nr) => (nr === recalculated ? 40 + ((index * 137) % 120) : undefined),
        retryMs: (nr) => (isCart(nr) ? 60 + ((index * 37) % 140) : undefined),
      });
      FLAKE_DEMO.failedCartMs.push(failedRequests.filter(isCart).at(-1).duration);
      FLAKE_DEMO.tracedAttempts ??= {
        failed: TEST_RUNS_CASES.find(
          (other) =>
            other.test_run_id === run.id &&
            other.test_case_id === flakyCaseId &&
            other.browser_name === row.browser_name &&
            other.status === 'failed',
        ),
        passed: row,
      };
    }
  }
}

// ── Verified flake fix (post-processing, rng-free) ──────────────────────────
// The UI project's pagination test flaked on main while its second page of
// rows was slow: each of its flaky runs gets the failed first attempt as its
// own execution row, with `GET /api/table/rows` slow on it and
// `GET /api/table/count` slow beside it. The count was also slow on two clean
// passes, so the flake profile ranks the rows first and the count second. The
// test passes in every run after its last flake; the flake-lab experiments
// below reproduce it with the rows delay, rule the count out, and verify the fix.
const FLAKE_FIX_ERROR =
  'Error: expect(locator).toHaveText(expected) failed\n\n' +
  "Locator:  getByTestId('page-indicator')\n" +
  'Expected: "Page 2 of 8"\n' +
  'Received: "Page 1 of 8"\n' +
  'Timeout:  5000ms\n' +
  `    at ${modelCallSite(3, 'Table pagination works correctly', -1)}`;
const FLAKE_FIX_SLOW_COUNT_PASSES = 2;
/** What the experiments below need from this block: the test, its failed attempts' delays, and its last flake. */
const FLAKE_FIX_DEMO = { caseId: null, failedRowsMs: [], failedCountMs: [], failureCommit: null, lastFlakeMs: null };
{
  const flaky = FLAKY_CASES[3];
  const caseDef = DEMO_PROJECTS.find((p) => p.id === 3).cases.find((c) => c.title === flaky.title);
  const flakyCaseId = caseIdByKey.get(`3\x00${caseDef.file}\x00${flaky.title}`);
  FLAKE_FIX_DEMO.caseId = flakyCaseId;
  // The second page of rows its Next page click loads, and the page count the page loads with it.
  const isRows = (nr) => nr.url.endsWith('/api/table/rows?page=2');
  const isCount = (nr) => nr.url.endsWith('/api/table/count');

  // Project 3 runs, newest first — the newest run has the smallest id.
  const proj3Runs = TEST_RUNS.filter((r) => r.project_id === 3).sort((a, b) => a.id - b.id);
  let slowCountPasses = 0;
  for (const [index, run] of proj3Runs.entries()) {
    const row = TEST_RUNS_CASES.find((r) => r.test_run_id === run.id && r.test_case_id === flakyCaseId);
    if (!row || row.status !== 'passed') continue;

    const requests = NETWORK_REQUESTS.filter((nr) => nr.test_runs_case_id === row.id);
    for (const nr of requests) {
      if (isRows(nr)) setRequestDuration(nr, 90 + ((index * 53) % 120));
      if (isCount(nr)) setRequestDuration(nr, 40 + ((index * 29) % 80));
    }

    if (row.retries !== 1) {
      // A clean pass; on main, the count was slow twice without breaking it.
      const slow = run.branch === 'main' && index % 3 === 1 && slowCountPasses < FLAKE_FIX_SLOW_COUNT_PASSES;
      if (slow) {
        slowCountPasses++;
        setRequestDuration(requests.find(isCount), 1100 + index * 10);
      }
      continue;
    }

    // A flaky run: the failed first attempt read the page indicator before the rows arrived.
    FLAKE_FIX_DEMO.failureCommit ??= run.metadata?.scm?.commit ?? null;
    FLAKE_FIX_DEMO.lastFlakeMs ??= run.start_time * 1000;
    const failedRequests = splitFlakyExecution(row, {
      error: FLAKE_FIX_ERROR,
      requests,
      failedMs: (nr) => (isCount(nr) ? 900 + ((index * 97) % 300) : undefined),
      lateMs: (nr) => (isRows(nr) ? 30 + ((index * 211) % 120) : undefined),
      retryMs: () => undefined,
    });
    for (const nr of failedRequests) {
      if (isRows(nr)) FLAKE_FIX_DEMO.failedRowsMs.push(nr.duration);
      if (isCount(nr)) FLAKE_FIX_DEMO.failedCountMs.push(nr.duration);
    }
  }
}

// ── An order-dependent flake (post-processing, rng-free) ────────────────────
// Web Dashboard's `toggles dark mode` saves the theme on the signed-in admin's
// row, and `updates the organization name` stamps that row as it saves the
// organization (ORDER_FLAKE in the story fixtures); every Playwright project of
// a run signs in as that admin against the same backend. A toggle that started
// before any organization test of its run had finished is a race: the theme
// save conflicts, the toggle's first attempt fails, and its retry, once the
// organization save is over, passes. The Playwright project most of the
// toggle's executions ran in, whose executions its path variation compares,
// holds at least ORDER_FLAKE.minRaces races: its closest calls become races,
// the organization tests that had finished then ending just after the toggle
// started (moved once the worker lanes are packed, below). Every race has the
// toggle flaky, and no other execution does.
/** What the coverage below needs from this block: the two tests, and how far each closest call's organization test moves. */
const ORDER_DEMO = { caseId: null, earlierCaseId: null, delays: new Map() };
{
  const { projectId, specFile, test, earlier, minRaces } = ORDER_FLAKE;
  const caseId = caseIdByKey.get(`${projectId}\x00${specFile}\x00${test}`);
  const earlierCaseId = caseIdByKey.get(`${projectId}\x00${specFile}\x00${earlier}`);
  if (!caseId || !earlierCaseId) throw new Error('ORDER_FLAKE names a test its project does not have');
  ORDER_DEMO.caseId = caseId;
  ORDER_DEMO.earlierCaseId = earlierCaseId;
  const rowsOf = (run, id) =>
    TEST_RUNS_CASES.filter((row) => row.test_run_id === run.id && row.test_case_id === id && row.started_at !== null);
  // Each toggle, with its run's organization tests that had finished when it started.
  const pairs = TEST_RUNS.filter((run) => run.project_id === projectId)
    .sort((a, b) => a.id - b.id)
    .flatMap((run) => {
      const others = rowsOf(run, earlierCaseId);
      if (others.length === 0) return [];
      return rowsOf(run, caseId).map((row) => {
        const finished = others.filter((o) => o.started_at + o.duration <= row.started_at);
        // How long before the toggle started the first organization test finished: negative when none had.
        const margin = row.started_at - Math.min(...others.map((o) => o.started_at + o.duration));
        return { run, row, finished, margin };
      });
    });
  const races = new Set(pairs.filter((p) => p.margin < 0).map((p) => p.row));
  const perProject = new Map();
  for (const { row } of pairs) perProject.set(row.browser_name, (perProject.get(row.browser_name) ?? 0) + 1);
  const compared = [...perProject.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const comparedRaces = () => pairs.filter((p) => p.row.browser_name === compared && races.has(p.row)).length;
  const closest = pairs
    .filter((p) => p.row.browser_name === compared && p.margin >= 0)
    .sort((a, b) => a.margin - b.margin);
  for (const { row, finished } of closest) {
    if (comparedRaces() >= minRaces) break;
    races.add(row);
    for (const other of finished) {
      const delay = row.started_at - (other.started_at + other.duration) + SEED_WORKER_GAP_MS;
      ORDER_DEMO.delays.set(other.id, Math.max(ORDER_DEMO.delays.get(other.id) ?? 0, delay));
    }
  }
  for (const { run, row } of pairs) {
    const race = races.has(row);
    if (race && row.status === 'passed' && row.retries === 0) {
      row.retries = 1;
      row.attempts = JSON.stringify([
        { retry: 0, status: 'failed', duration: Math.round(row.duration / 2), startedAt: row.started_at },
        { retry: 1, status: 'passed', duration: row.duration, startedAt: row.started_at + row.duration },
      ]);
      run.flaky_tests += 1;
    } else if (!race && row.retries > 0) {
      row.retries = 0;
      row.attempts = JSON.stringify([
        { retry: 0, status: row.status, duration: row.duration, startedAt: row.started_at },
      ]);
      run.flaky_tests -= 1;
    }
  }
}

// ── Each flaky test flaked (post-processing, rng-free) ──────────────────────
// Every project's flaky test passed on retry at least twice, its oldest clean passes turned flaky where the draws gave
// it fewer: the evidence its quarantine reason names.
{
  const runStart = new Map(TEST_RUNS.map((run) => [run.id, run.start_time]));
  for (const [projectId, flaky] of Object.entries(FLAKY_CASES)) {
    const caseDef = DEMO_PROJECTS.find((p) => p.id === Number(projectId)).cases.find((c) => c.title === flaky.title);
    const caseId = caseIdByKey.get(`${projectId}\x00${caseDef.file}\x00${flaky.title}`);
    const rows = TEST_RUNS_CASES.filter((row) => row.test_case_id === caseId).sort(
      (a, b) => runStart.get(a.test_run_id) - runStart.get(b.test_run_id),
    );
    let flakyCount = rows.filter((row) => row.status === 'passed' && row.retries > 0).length;
    for (const row of rows) {
      if (flakyCount >= 2) break;
      if (row.status !== 'passed' || row.retries !== 0 || row.started_at === null) continue;
      row.retries = 1;
      row.attempts = JSON.stringify([
        { retry: 0, status: 'failed', duration: Math.round(row.duration / 2), startedAt: row.started_at },
        { retry: 1, status: 'passed', duration: row.duration, startedAt: row.started_at + row.duration },
      ]);
      TEST_RUNS.find((run) => run.id === row.test_run_id).flaky_tests += 1;
      flakyCount++;
    }
  }
}

// ── Failed attempts of the other retry passes (post-processing, rng-free) ───
// The reporter stores every attempt as its own execution. Each remaining test
// that passed on retry gets its failed first attempt as its own row, with the
// error its flaky case declares, so its attempts link to real executions.
{
  const attemptKey = (row) => `${row.test_run_id}|${row.test_case_id}|${row.browser_name}`;
  const failedAttempts = new Set(
    TEST_RUNS_CASES.filter((row) => ['failed', 'timedOut'].includes(row.status) && row.retries === 0).map(attemptKey),
  );
  const retryPasses = TEST_RUNS_CASES.filter(
    (row) => row.status === 'passed' && row.retries > 0 && !failedAttempts.has(attemptKey(row)),
  );
  for (const row of retryPasses) {
    const { projectId } = caseById.get(row.test_case_id);
    const error = FLAKY_CASES[projectId]?.error;
    if (!error)
      throw new Error(`Retry pass ${row.id}: give FLAKY_CASES[${projectId}] the error its failed attempt reports`);
    const { failedRequest } = FLAKY_CASES[projectId];
    splitFlakyExecution(row, {
      error,
      requests: NETWORK_REQUESTS.filter((nr) => nr.test_runs_case_id === row.id),
      failedMs: () => undefined,
      failure: (nr) =>
        failedRequest && nr.method === failedRequest.method && nr.url.endsWith(failedRequest.path)
          ? failedRequest.failure
          : undefined,
      retryMs: () => undefined,
    });
  }
}

/**
 * Move an execution `delta` ms in time, with every timestamp it carries and
 * its `requests`' (by default, every request it made).
 */
function shiftExecution(row, delta, requests = NETWORK_REQUESTS.filter((req) => req.test_runs_case_id === row.id)) {
  const shiftAll = (list, key) => (list ? list.map((e) => ({ ...e, [key]: e[key] + delta })) : list);
  row.started_at += delta;
  row.created_at += delta;
  row.attempts = JSON.stringify(shiftAll(JSON.parse(row.attempts), 'startedAt'));
  row.steps = shiftAll(row.steps, 'startTime');
  row.step_events = shiftAll(row.step_events, 'startedAt');
  row.console_logs = shiftAll(row.console_logs, 'timestamp');
  row.dialogs = shiftAll(row.dialogs, 'closedAt');
  for (const req of requests) {
    req.start_time += delta;
    req.server_logs = shiftAll(req.server_logs, 'timestamp');
  }
}

/**
 * A run's duration as the reporter records it: the run's setup before its first test, the span of its started
 * executions (`rows`), and its teardown after the last one. The executions move after the setup with every timestamp
 * they carry.
 */
function settleRunDuration(run, rows) {
  const clock = partRng(run.id, 0xd0a7);
  const setupMs = 1200 + Math.floor(clock() * 1600);
  const teardownMs = 600 + Math.floor(clock() * 900);
  const startMs = run.start_time * 1000;
  const delta = startMs + setupMs - Math.min(...rows.map((row) => row.started_at));
  if (delta !== 0) for (const row of rows) shiftExecution(row, delta);
  run.duration = Math.max(...rows.map((row) => row.started_at + (row.duration ?? 0))) + teardownMs - startMs;
  run.updated_at = run.start_time + Math.ceil(run.duration / 1000);
}

// ── Worker lanes without holes (post-processing, rng-free) ──────────────────
// A skipped or did-not-run test never ran on a worker — Playwright reports it
// with no worker index — so it leaves its lane, and the tests after it on that
// worker move up into the time it held, with every timestamp they carry. The
// lanes then read as a real run's: back to back, SEED_WORKER_GAP_MS apart.
{
  const requestsByCase = new Map();
  for (const req of NETWORK_REQUESTS) {
    const list = requestsByCase.get(req.test_runs_case_id);
    if (list) list.push(req);
    else requestsByCase.set(req.test_runs_case_id, [req]);
  }
  const shiftCase = (row, delta) => shiftExecution(row, delta, requestsByCase.get(row.id) ?? []);

  const lanes = new Map();
  const runStart = new Map();
  for (const row of TEST_RUNS_CASES) {
    if (row.started_at !== null) {
      runStart.set(row.test_run_id, Math.min(runStart.get(row.test_run_id) ?? Infinity, row.started_at));
    }
    if (row.status === 'skipped' || row.status === 'didnotrun') {
      row.worker_index = null;
      continue;
    }
    const key = `${row.test_run_id}|${row.worker_index}`;
    const lane = lanes.get(key);
    if (lane) lane.push(row);
    else lanes.set(key, [row]);
  }
  for (const lane of lanes.values()) {
    lane.sort((a, b) => a.started_at - b.started_at);
    let cursor = runStart.get(lane[0].test_run_id);
    for (const row of lane) {
      if (row.started_at > cursor) shiftCase(row, cursor - row.started_at);
      cursor = row.started_at + (row.duration ?? 0) + SEED_WORKER_GAP_MS;
    }
  }
}

// ── The order-dependent flake's closest calls (post-processing, rng-free) ───
// In each run the order-dependent flake's block made a race, the organization
// test moves later on its worker, with the tests after it, to end just after
// the toggle started.
for (const [rowId, delta] of ORDER_DEMO.delays) {
  const row = TEST_RUNS_CASES.find((r) => r.id === rowId);
  const lane = TEST_RUNS_CASES.filter(
    (r) => r.test_run_id === row.test_run_id && r.worker_index === row.worker_index && r.started_at >= row.started_at,
  );
  for (const r of lane) shiftExecution(r, delta);
}

// ── A run's duration (post-processing) ──────────────────────────────────────
{
  const rowsByRun = new Map();
  for (const row of TEST_RUNS_CASES) {
    if (row.started_at === null) continue;
    const rows = rowsByRun.get(row.test_run_id);
    if (rows) rows.push(row);
    else rowsByRun.set(row.test_run_id, [row]);
  }
  for (const run of TEST_RUNS) {
    const rows = rowsByRun.get(run.id);
    if (rows) settleRunDuration(run, rows);
  }
}

/**
 * The run a story with coverage records it on: its newest failing run in Chromium, the one browser that records
 * browser coverage, else its newest failing run.
 */
function coverageRunOf(story) {
  const failures = TEST_RUNS_CASES.filter(
    (trc) => trc.failure_cluster_id === story.clusterId && trc.status === 'failed',
  );
  const inChromium = failures.filter((trc) => trc.browser?.browserName === 'chromium');
  const failingRunIds = new Set((inChromium.length ? inChromium : failures).map((trc) => trc.test_run_id));
  return TEST_RUNS.filter((r) => failingRunIds.has(r.id)).reduce(
    (newest, r) => (!newest || r.start_time > newest.start_time ? r : newest),
    null,
  );
}

/**
 * Run `run` as two CI shards, each on its own machine numbering its own workers from 0 as Playwright does: the first
 * half of the workers ran on shard 1, the rest on shard 2. Each shard's span is the one its end records
 * (`metadata.shards`): both start with the run, each ends with its last test, and the last to end ends the run, whose
 * duration runs from the first start to that end. `rows` are the run's executions a worker ran.
 */
function shardRun(run, rows) {
  const workers = [...new Set(rows.map((row) => row.worker_index))].sort((a, b) => a - b);
  if (workers.length < 2) throw new Error(`Run ${run.id} has one worker to shard`);
  const half = Math.ceil(workers.length / 2);
  for (const row of rows) {
    const position = workers.indexOf(row.worker_index);
    row.shard_index = position < half ? 1 : 2;
    row.worker_index = position < half ? position : position - half;
  }
  run.shard_total = 2;
  run.shard_index = 1;
  run.shards_finished = 2;
  const runStartMs = run.start_time * 1000;
  const runEndMs = runStartMs + run.duration;
  const ends = [1, 2].map((shard) => {
    const own = rows.filter((row) => row.shard_index === shard);
    return {
      shard,
      workers: new Set(own.map((row) => row.worker_index)).size,
      end: Math.max(...own.map((row) => row.started_at + (row.duration ?? 0))),
    };
  });
  const lastEnd = Math.max(...ends.map((entry) => entry.end));
  run.metadata.shards = ends.map(({ shard, workers: count, end }) => {
    const endMs = end === lastEnd ? runEndMs : Math.min(end, runEndMs);
    return {
      shardIndex: shard,
      startTime: new Date(runStartMs).toISOString(),
      endTime: new Date(endMs).toISOString(),
      duration: endMs - runStartMs,
      workers: count,
    };
  });
}

// API Integration's newest nightly run ran as two CI shards.
{
  const nightly = TEST_RUNS.filter((run) => run.project_id === 2 && RUN_EVENTS.get(run.id)?.kind === 'nightly').reduce(
    laterRun,
  );
  shardRun(
    nightly,
    TEST_RUNS_CASES.filter(
      (row) => row.test_run_id === nightly.id && row.worker_index !== null && row.status !== 'didnotrun',
    ),
  );
}

// ── Resources: a leaky run and its history (post-processing, rng-free) ──────
// Web Dashboard's newest run is a leaky one: its login fixture opens a browser
// context per test and never closes it, so every test after the first finds
// the earlier tests' pages still open in its worker. The two runs before it and
// the run its coverage was recorded on close what they open, but one of their
// tests has left a server running in its worker for a while. The coverage run
// ran as two CI shards, each on its own machine with its own workers, so it
// carries one report per shard. Each run carries what its executions cost and
// its report, as the reporter sends them, and the findings' history is written
// as the server records it on finish.
const TEST_RUN_RESOURCE_REPORTS = [];
const RESOURCE_FINDINGS = [];
const RESOURCE_OCCURRENCES = [];
{
  const webRuns = TEST_RUNS.filter((run) => run.project_id === 5).sort((a, b) => b.start_time - a.start_time);
  const coverageRuns = FAILURE_STORIES.filter((story) => story.coverage && story.projectId === 5)
    .map(coverageRunOf)
    .filter(Boolean);
  const [shardedRun] = coverageRuns;
  const reported = [...new Set([...webRuns.slice(0, 3), ...coverageRuns])].sort((a, b) => b.start_time - a.start_time);
  const reportByRun = new Map();
  for (const [index, run] of reported.entries()) {
    const leaky = index === 0;
    const rows = TEST_RUNS_CASES.filter(
      (row) => row.test_run_id === run.id && row.worker_index !== null && row.status !== 'didnotrun',
    );
    if (run === shardedRun) shardRun(run, rows);
    const shards = new Map();
    for (const row of rows) {
      const shard = row.shard_index ?? null;
      const lanes = shards.get(shard) ?? new Map();
      const lane = lanes.get(row.worker_index) ?? [];
      lane.push(row);
      lanes.set(row.worker_index, lane);
      shards.set(shard, lanes);
    }
    const parts = [];
    for (const [shard, lanes] of [...shards.entries()].sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0))) {
      let artifactBytes = 0;
      for (const lane of lanes.values()) {
        lane.sort((a, b) => a.started_at - b.started_at);
        lane.forEach((row, position) => {
          row.resources = demoExecutionResources({
            seq: row.id,
            durationMs: row.duration ?? 0,
            openAtStart: position,
            leaky,
          });
          artifactBytes += Object.values(row.resources.artifactBytes).reduce((sum, n) => sum + n, 0);
        });
      }
      const report = demoResourceReport({
        leaky,
        // The server left running belongs to one worker, so to one shard.
        handle: shard === null || shard === 1,
        wallMs: run.duration,
        workers: [...lanes.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([worker, lane]) => ({
            worker,
            tests: lane.length,
            spans: lane.map((row) => [row.started_at, row.started_at + (row.duration ?? 0)]),
            cases: lane.map((row) => {
              const testCase = TEST_CASES.find((c) => c.id === row.test_case_id);
              return {
                title: testCase?.title ?? '',
                file: testCase?.file_path ?? '',
                failed: row.status === 'failed' || row.status === 'timedOut',
              };
            }),
          })),
        fixtureFile: 'tests/admin/fixtures.ts',
        handleTest: { title: 'exports the monthly report as CSV', file: 'tests/admin/reports.spec.ts' },
        artifactBytes,
        shardIndex: shard,
      });
      parts.push(report);
      TEST_RUN_RESOURCE_REPORTS.push({
        id: TEST_RUN_RESOURCE_REPORTS.length + 1,
        run_id: run.id,
        shard: shard ?? 0,
        report,
        updated_at: run.updated_at,
      });
    }
    reportByRun.set(run.id, { findings: parts.flatMap((part) => part.findings) });
  }

  // The history, oldest run first, as recordRunResourceFindings writes it.
  const byFingerprint = new Map();
  for (const run of [...reported].reverse()) {
    for (const finding of reportByRun.get(run.id).findings) {
      const fingerprint = resourceFingerprint(finding);
      let row = byFingerprint.get(fingerprint);
      if (!row) {
        row = {
          id: RESOURCE_FINDINGS.length + 1,
          project_id: run.project_id,
          fingerprint,
          verdict: finding.verdict,
          kind: finding.kind,
          place: finding.where,
          site: finding.site ?? null,
          first_seen_run_id: run.id,
          last_seen_run_id: run.id,
          first_seen_at: run.start_time,
          last_seen_at: run.start_time,
          occurrences: 0,
          status: 'open',
          clean_runs: 0,
          created_at: run.start_time,
          updated_at: run.start_time,
        };
        byFingerprint.set(fingerprint, row);
        RESOURCE_FINDINGS.push(row);
      }
      row.last_seen_run_id = run.id;
      row.last_seen_at = run.start_time;
      row.occurrences++;
      row.updated_at = run.start_time;
      RESOURCE_OCCURRENCES.push({
        id: RESOURCE_OCCURRENCES.length + 1,
        finding_id: row.id,
        run_id: run.id,
        branch: run.branch,
        count: finding.count,
        tests: finding.tests,
        held_ms: finding.heldMs ?? null,
        after_test_cpu_ms: finding.afterTestCpuMs ?? null,
        pages: finding.pages ?? null,
      });
    }
  }
}

// ── Environment snapshots (post-processing, rng-free) ───────────────────────
// Where each run executed, as the reporter and the capture fixtures record it
// (`shared/demo/demo-environments.mjs`): every run's CI runner and each
// project's page, the newest three runs of each project on a newer runner
// image, the oldest passing checkout run on the self-hosted Paris runner, the
// sharded web run's second shard in another time zone (API Integration's
// sharded run has two alike shards), and the checkout API's clock 3 s ahead on
// a recent checkout run. The markers the server writes for them are replayed
// below, once the incident runs are known.
const TEST_RUN_ENVIRONMENT_SNAPSHOTS = [];
const ENVIRONMENT_MARKERS = [];
/** Run id → its snapshots, as the server reads them back. */
const SNAPSHOTS_BY_RUN = new Map();
/** Stores a snapshot of a run; the runs added after this pass store theirs with it. */
let pushRunSnapshot = null;
{
  const byProject = new Map();
  for (const run of TEST_RUNS) {
    const list = byProject.get(run.project_id) ?? [];
    list.push(run);
    byProject.set(run.project_id, list);
  }
  /** Each run's projects, from its executions: name → its config. */
  const projectsByRun = new Map();
  for (const row of TEST_RUNS_CASES) {
    const name = row.browser?.projectName;
    if (!name) continue;
    const projects = projectsByRun.get(row.test_run_id) ?? new Map();
    if (!projects.has(name)) projects.set(name, row.browser);
    projectsByRun.set(row.test_run_id, projects);
  }
  const push = (run, snapshot) => {
    const clean = sanitizeEnvironmentSnapshot(snapshot);
    TEST_RUN_ENVIRONMENT_SNAPSHOTS.push({
      id: TEST_RUN_ENVIRONMENT_SNAPSHOTS.length + 1,
      run_id: run.id,
      kind: clean.kind,
      scope: environmentScope(clean),
      snapshot: clean,
      digest: environmentDigest(clean),
      captured_at: run.start_time,
    });
    const list = SNAPSHOTS_BY_RUN.get(run.id) ?? [];
    list.push(clean);
    SNAPSHOTS_BY_RUN.set(run.id, list);
  };
  pushRunSnapshot = push;
  const browsers = (run, options) => {
    const projects = [...(projectsByRun.get(run.id) ?? new Map()).entries()].sort((x, y) => x[0].localeCompare(y[0]));
    for (const [project, browser] of projects) {
      push(
        run,
        demoBrowser({
          ...options,
          project,
          browserName: browser?.browserName ?? null,
          colorScheme: browser?.colorScheme ?? 'light',
        }),
      );
    }
  };
  for (const runs of byProject.values()) {
    runs.sort((a, b) => b.start_time - a.start_time || b.id - a.id);
    // The Paris runner took the oldest passing full checkout CI run, long before any failure's last pass.
    const parisRun = runs.findLast(
      (run) => run.project_id === 1 && run.origin === 'ci' && run.status === 'passed' && run.is_full_run === 1,
    );
    runs.forEach((run, index) => {
      const newer = index < 3;
      const paris = run === parisRun;
      if (run.shard_total === 2 && run.project_id === WEB_DASHBOARD_PROJECT_ID) {
        push(run, demoCiRunner({ shardIndex: 1, newerImage: newer }));
        push(run, demoCiRunner({ shardIndex: 2, newerImage: newer, timeZone: 'America/New_York', host: 'fv-az207-3' }));
        browsers(run, { shardIndex: 1 });
        browsers(run, { shardIndex: 2, timeZone: 'America/New_York' });
      } else if (run.shard_total === 2) {
        push(run, demoCiRunner({ shardIndex: 1, newerImage: newer }));
        push(run, demoCiRunner({ shardIndex: 2, newerImage: newer, host: 'fv-az207-8' }));
        browsers(run, { shardIndex: 1 });
        browsers(run, { shardIndex: 2 });
      } else if (paris) {
        push(run, demoParisRunner());
        browsers(run, { timeZone: 'Europe/Paris', locale: 'fr-FR' });
      } else {
        push(run, demoCiRunner({ newerImage: newer }));
        browsers(run);
      }
      if (run.project_id === 1) {
        const origin = RUN_BASE_URLS.get(run.id);
        push(run, demoServer({ origin, clockOffsetMs: index === 0 ? 3100 : 12 }));
      }
    });
  }
}

// ── Environment incident (post-processing, rng-free) ────────────────────────
// One checkout run against staging where the staging host refused every
// connection: almost every test fails navigating to it, so the run carries the
// incident flag the server's classifier writes (`metadata.incident`, rule
// `host-unreachable`) and one auto `incident` marker, and is left out of flaky
// scores, baselines and regression signals. Its failures join no cluster.
const INCIDENT_PASSED_CASES = 1;
const incidentRunIds = new Set();
const INCIDENT_MARKERS = [];
{
  const proj1Runs = TEST_RUNS.filter((r) => r.project_id === 1).sort((a, b) => a.id - b.id);
  const oldestId = proj1Runs[proj1Runs.length - 1].id;
  const rowsOf = (runId) => TEST_RUNS_CASES.filter((row) => row.test_run_id === runId);
  const target = proj1Runs
    .slice(3)
    .find(
      (r) =>
        r.id !== oldestId &&
        r.environment === 'staging' &&
        r.status === 'passed' &&
        r.flaky_tests === 0 &&
        r.kept_at === null &&
        r.is_full_run === 1 &&
        rowsOf(r.id).every((row) => ['passed', 'skipped'].includes(row.status) && row.retries === 0),
    );
  if (!target) throw new Error('No checkout run on staging can host the incident');

  const rows = rowsOf(target.id)
    .filter((row) => row.status === 'passed')
    .sort((a, b) => a.started_at - b.started_at);
  // A serial group stops at its first failure: the rest of its tests did not run.
  const checkout = DEMO_PROJECTS.find((p) => p.id === 1);
  const serialBlockers = new Map();
  const failing = [];
  const blocked = [];
  for (const row of rows.slice(INCIDENT_PASSED_CASES)) {
    const caseDef = caseById.get(row.test_case_id);
    if (checkout.suites[caseDef.file]?.mode !== 'serial') failing.push(row);
    else if (serialBlockers.has(caseDef.file)) blocked.push([row, serialBlockers.get(caseDef.file)]);
    else {
      serialBlockers.set(caseDef.file, `${caseDef.file}:${caseDef.declLine}:${caseDef.declColumn}`);
      failing.push(row);
    }
  }
  for (const [row, blockedBy] of blocked) markDidNotRun(row, 'previous-failure', blockedBy);
  const failingIds = new Set([...failing, ...blocked.map(([row]) => row)].map((row) => row.id));
  for (let k = NETWORK_REQUESTS.length - 1; k >= 0; k--) {
    if (failingIds.has(NETWORK_REQUESTS[k].test_runs_case_id)) NETWORK_REQUESTS.splice(k, 1);
  }
  for (const row of failing) {
    const caseDef = caseById.get(row.test_case_id);
    const url = incidentUrl(caseDef);
    row.status = 'failed';
    row.duration = 120 + (row.id % 7) * 15;
    row.error = incidentNavigationError(caseDef);
    row.attempts = JSON.stringify([{ retry: 0, status: 'failed', duration: row.duration, startedAt: row.started_at }]);
    // The page never loaded: the navigation is its one step, which failed, and there is no page evidence.
    const navigation = {
      title: 'Navigate',
      subtitle: firstNavigation(caseDef).path,
      category: 'navigation',
      duration: row.duration - 20,
      startTime: row.started_at + 10,
      params: { url },
      location: firstNavigation(caseDef).location,
      failed: true,
      error: { message: row.error.split('\n')[0] },
    };
    row.steps = [navigation];
    row.locator_pages_payload_id = null;
    row.step_events = null;
    row.wasted_time_ms = 0;
    row.slowest_step = navigation.title;
    row.slowest_step_duration = navigation.duration;
    row.web_vitals = null;
    row.page_state = null;
    row.ai_usage = null;
    row.console_logs = null;
    row.dialogs = null;
    row.aria_snapshot = null;
    // The network capture holds the one navigation the test tried: refused.
    NETWORK_REQUESTS.push({
      id: nrId++,
      test_runs_case_id: row.id,
      test_run_id: target.id,
      method: 'GET',
      url,
      normalized_url: seedNormalizeUrl(url),
      status: 0,
      duration: row.duration - 20,
      start_time: row.started_at + 10,
      resource_type: 'document',
      content_type: null,
      server_logs: null,
      server_traces: null,
      failure: 'net::ERR_CONNECTION_REFUSED',
    });
  }

  // The refused navigations took no time, so each worker's next test starts right after one, and the run ends sooner.
  const lanes = new Map();
  for (const row of rowsOf(target.id)) {
    if (row.started_at === null || row.worker_index === null) continue;
    lanes.set(row.worker_index, [...(lanes.get(row.worker_index) ?? []), row]);
  }
  for (const lane of lanes.values()) {
    lane.sort((a, b) => a.started_at - b.started_at);
    let cursor = lane[0].started_at;
    for (const row of lane) {
      if (row.started_at > cursor) shiftExecution(row, cursor - row.started_at);
      cursor = row.started_at + (row.duration ?? 0) + SEED_WORKER_GAP_MS;
    }
  }
  settleRunDuration(
    target,
    rowsOf(target.id).filter((row) => row.started_at !== null),
  );

  const executed = rows.length - blocked.length;
  target.status = 'failed';
  target.failed_tests = failing.length;
  target.passed_tests = executed - failing.length;
  target.did_not_run_tests += blocked.length;
  target.label = null;
  RUN_BASE_URLS.set(target.id, `https://${INCIDENT_HOST}`);
  // The classifier reads one failure of each test that passed in none of the run's projects.
  const passedCases = new Set(
    rowsOf(target.id)
      .filter((row) => row.status === 'passed')
      .map((row) => row.test_case_id),
  );
  const hostFailures = new Set(
    failing.filter((row) => !passedCases.has(row.test_case_id)).map((row) => row.test_case_id),
  ).size;
  const reason =
    `${failing.length} of ${executed} tests failed, ${hostFailures} of them navigating or connecting to ` +
    `${INCIDENT_HOST} (connection refused).`;
  target.metadata.incident = {
    rule: 'host-unreachable',
    reason,
    host: INCIDENT_HOST,
    projects: [],
    failedTests: failing.length,
    executedTests: executed,
    hostFailures,
    decidedBy: 'rule',
    decidedAt: new Date((target.start_time + 600) * 1000).toISOString(),
    firstRunId: target.id,
  };
  incidentRunIds.add(target.id);
  INCIDENT_MARKERS.push({
    project_id: 1,
    occurred_at: target.start_time,
    label: `Environment incident: ${INCIDENT_HOST}`,
    description: reason,
    category: 'incident',
    environment: 'staging',
    source: 'auto',
    run_id: target.id,
    created_at: target.start_time + 600,
    updated_at: target.start_time + 600,
  });
}

// ── Errors outside the tests (post-processing, rng-free) ────────────────────
// The newest checkout run its failure budget stopped (`maxFailures`, its last
// tests did not run): Playwright said so outside any test, then the teardown of
// a worker fixture threw as its worker stopped, which names that worker (its
// lane and its Playwright project), and the global teardown, which still ran,
// threw. The reporter sends them as the run's errors outside any test
// (`onError`), in that order, each as `sanitizeRunErrors` keeps it.
{
  const target = TEST_RUNS.filter((r) => r.project_id === 1 && r.status === 'interrupted' && !incidentRunIds.has(r.id))
    .sort((a, b) => a.id - b.id)
    .at(0);
  if (!target) throw new Error('No checkout run stopped by its failure budget can carry errors outside its tests');
  const worker = TEST_RUNS_CASES.find(
    (row) => row.test_run_id === target.id && row.browser_name && row.worker_index != null,
  );
  if (!worker) throw new Error('The checkout run stopped by its failure budget ran no test on a worker');
  target.run_errors = JSON.stringify([
    {
      message: `\u001b[31mTesting stopped early after ${target.failed_tests} maximum allowed failures.\u001b[39m`,
      stack: null,
      location: null,
    },
    {
      message: 'Error: worker fixture "paymentSandbox" could not release the sandbox account: 423 Locked',
      stack: '    at paymentSandbox (/home/jenkins/agent/workspace/checkout/tests/support/fixtures.ts:42:13)',
      location: { file: 'tests/support/fixtures.ts', line: 42, column: 13 },
      parallelIndex: worker.worker_index,
      ...(worker.shard_index != null && { shardIndex: worker.shard_index }),
      playwrightProject: worker.browser_name,
    },
    {
      message: 'Error: global teardown could not delete the test tenant ci-checkout-7f3a: 409 Conflict (open orders)',
      stack: [
        '    at deleteTenant (/home/jenkins/agent/workspace/checkout/tests/support/tenants.ts:31:11)',
        '    at async globalTeardown (/home/jenkins/agent/workspace/checkout/tests/global-teardown.ts:8:3)',
      ].join('\n'),
      location: { file: 'tests/support/tenants.ts', line: 31, column: 11 },
    },
  ]);
}

// ── Test output (post-processing, rng-free) ─────────────────────────────────
// What a story's failing attempt wrote to stdout and stderr, stored through
// case_payloads as the server stores it, on each execution that still fails
// with the story's error.
{
  const outputPayloadId = (projectId, content, createdAt) => {
    if (!content) return null;
    const key = `${projectId}\x00output\x00${content}`;
    if (!casePayloadIds.has(key)) {
      const id = CASE_PAYLOADS.length + 1;
      CASE_PAYLOADS.push({
        id,
        project_id: projectId,
        hash: createHash('sha256').update(content).digest('hex'),
        content,
        size: content.length,
        created_at: createdAt,
      });
      casePayloadIds.set(key, id);
    }
    return casePayloadIds.get(key);
  };
  const runStart = new Map(TEST_RUNS.map((r) => [r.id, r.start_time]));
  for (const row of TEST_RUNS_CASES) {
    const entry = storyByCaseId.get(row.test_case_id);
    const output = entry?.story.evidence.outputOnFail;
    if (!output || row.status !== 'failed' || row.error !== entry.failingCase.error) continue;
    const createdAt = runStart.get(row.test_run_id);
    const stdout = outputPayloadId(entry.story.projectId, output.stdout, createdAt);
    const stderr = outputPayloadId(entry.story.projectId, output.stderr, createdAt);
    if (stdout) row.stdout_payload_id = stdout;
    if (stderr) row.stderr_payload_id = stderr;
  }
}

// ── Regression / new-flaky signals ──────────────────────────────────────────

/** The origins no run baseline reads: lab runs, runs that investigate a failure, and private runs. */
const NO_BASELINE_ORIGINS = new Set(['flake-lab', 'probe', 'bisect', 'reproduce', 'request']);

/**
 * The run `selectBaselineRun` compares `run` with (`run-baseline`): the newest earlier passing complete run of the
 * project, no environment incident, on the run's branch, then the branch it targets (its pull request's base, else the
 * project's default), then any branch, in its environment first.
 */
function runBaselineOf(run) {
  const earlier = TEST_RUNS.filter(
    (r) =>
      r.project_id === run.project_id &&
      r.start_time < run.start_time &&
      r.is_full_run === 1 &&
      r.status === 'passed' &&
      !NO_BASELINE_ORIGINS.has(r.origin) &&
      !incidentRunIds.has(r.id),
  ).sort((a, b) => b.start_time - a.start_time);
  const target = run.metadata?.scm?.baseBranch ?? SCM_REPOS[run.project_id]?.defaultBranch ?? 'main';
  const branches = run.branch ? [...new Set([run.branch, target]), null] : [null];
  for (const sameEnvironment of run.environment ? [true, false] : [false]) {
    for (const branch of branches) {
      const found = earlier.find(
        (r) => (!sameEnvironment || r.environment === run.environment) && (branch === null || r.branch === branch),
      );
      if (found) return found;
    }
  }
  return null;
}

/** A result's key: its test, its Playwright project and its repetition. */
const resultKeyOf = (row) => `${row.test_case_id}|${row.browser_name ?? ''}|${row.repeat_each_index ?? 0}`;

/** The final attempt of each result among `rows`: its highest retry, the later of two with as many. */
function finalAttemptsOf(rows) {
  const finals = new Map();
  for (const row of rows) {
    const final = finals.get(resultKeyOf(row));
    if (!final || row.retries > final.retries || (row.retries === final.retries && row.id > final.id)) {
      finals.set(resultKeyOf(row), row);
    }
  }
  return [...finals.values()];
}

/** A developer's own runs (`LOCAL_RUN_ORIGINS`, `shared/run-eligibility.ts`). */
const LOCAL_RUN_ORIGINS = ['local', 'desktop', 'editor'];
/** The run origins fix verification never reads (`RUN_USES['fix-verification']`): lab, investigation and private runs. */
const NOT_VERIFYING_ORIGINS = new Set(['flake-lab', 'probe', 'bisect', 'reproduce', 'request']);

/**
 * Whether the result `row` of `run` is no new failure, as `alreadyFailing` (`server/utils/compute-regression-signals.ts`)
 * reads it: the test failed in the newest earlier run of the run's own branch that ran it, or in the newest one since
 * the baseline, on that branch or the baseline's, in its environment. A failure an editor's run, a bisect step or an
 * environment incident saw counts for nothing, nor one of a developer's own run for a run that is not one.
 */
function failedInPreviousRun(run, baseline, row, rowsByRun) {
  const earlier = TEST_RUNS.filter(
    (r) =>
      r.project_id === run.project_id &&
      r.id !== run.id &&
      r.start_time < run.start_time &&
      (!run.environment || r.environment === run.environment) &&
      r.origin !== 'editor' &&
      !NOT_VERIFYING_ORIGINS.has(r.origin) &&
      !r.metadata?.incident &&
      (LOCAL_RUN_ORIGINS.includes(run.origin) || !LOCAL_RUN_ORIGINS.includes(r.origin)),
  ).sort((a, b) => b.start_time - a.start_time || b.id - a.id);
  const failedInNewestOf = (runs) => {
    for (const candidate of runs) {
      const result = finalAttemptsOf(rowsByRun.get(candidate.id) ?? []).find(
        (other) => resultKeyOf(other) === resultKeyOf(row) && ['passed', 'failed', 'timedOut'].includes(other.status),
      );
      if (result) return result.status !== 'passed';
    }
    return false;
  };
  const sinceBaseline = earlier.filter(
    (r) =>
      r.start_time > baseline.start_time && (!run.branch || r.branch === run.branch || r.branch === baseline.branch),
  );
  return (
    failedInNewestOf(earlier.filter((r) => (r.branch ?? null) === (run.branch ?? null))) ||
    failedInNewestOf(sinceBaseline)
  );
}

// Mirror the server's computeRegressionSignals: each run's final results are
// compared with its baseline run's (`runBaselineOf`), by test and Playwright
// project; a failure where the baseline passed is a new regression in the first
// run it shows in (`failedInPreviousRun`), and a pass on retry where the
// baseline passed cleanly is newly flaky. An environment
// incident gets no signals. The runs added later get theirs once they exist
// (`signalRegressions` again, before the ids are put in time order).
function signalRegressions(runs) {
  const rowsByRun = new Map();
  for (const row of TEST_RUNS_CASES) {
    const rows = rowsByRun.get(row.test_run_id);
    if (rows) rows.push(row);
    else rowsByRun.set(row.test_run_id, [row]);
  }
  const flaky = (row) => row.status === 'passed' && row.retries > 0;
  for (const run of runs) {
    if (incidentRunIds.has(run.id)) continue;
    const baseline = runBaselineOf(run);
    if (!baseline) continue;
    const before = new Map(finalAttemptsOf(rowsByRun.get(baseline.id) ?? []).map((row) => [resultKeyOf(row), row]));
    for (const row of finalAttemptsOf(rowsByRun.get(run.id) ?? [])) {
      const was = before.get(resultKeyOf(row));
      if (!was || was.status !== 'passed') continue;
      const failed = row.status === 'failed' || row.status === 'timedOut';
      row.is_new_regression = failed && !failedInPreviousRun(run, baseline, row, rowsByRun) ? 1 : 0;
      if (flaky(row) && !flaky(was)) row.is_new_flaky = 1;
    }
  }
}

// ── Interrupted tests (post-processing, rng-free) ───────────────────────────
// A run that reached its max failures stops as its last failing test ends:
// Playwright schedules no test after it, and cuts short the tests in flight,
// which it reports `interrupted`, an outcome of none (neither passed, failed,
// skipped nor did not run). In each such run, a test that started after that
// moment did not run, and one still running then is interrupted there, its
// steps, requests and console cut at the stop, so the run page's count bar
// names the gap ("1 interrupted") and the history strips draw it neutral. A
// run with no test in flight then has the first of its unreached tests start
// on the lane that came free first and run until the stop.
{
  const interruptedRuns = TEST_RUNS.filter((run) => run.status === 'interrupted' && run.origin === 'ci');
  const byRun = new Map();
  for (const row of TEST_RUNS_CASES) {
    const rows = byRun.get(row.test_run_id);
    if (rows) rows.push(row);
    else byRun.set(row.test_run_id, [row]);
  }
  const requestsOf = (row) => NETWORK_REQUESTS.filter((nr) => nr.test_runs_case_id === row.id);
  const dropRequests = (ids) => {
    for (let k = NETWORK_REQUESTS.length - 1; k >= 0; k--) {
      if (ids.has(NETWORK_REQUESTS[k].test_runs_case_id)) NETWORK_REQUESTS.splice(k, 1);
    }
  };
  for (const run of interruptedRuns) {
    const rows = byRun.get(run.id) ?? [];
    const retried = new Set(rows.filter((r) => r.retries > 0).map(resultKeyOf));
    // The failures that count toward the budget: final results, not a retried test's failed attempt.
    const failures = rows.filter((r) => r.status === 'failed' && r.retries === 0 && !retried.has(resultKeyOf(r)));
    if (failures.length === 0) continue;
    const stopMs = Math.max(...failures.map((r) => r.started_at + r.duration));
    const unreached = new Set();
    let inFlight = 0;
    for (const row of rows) {
      if (row.started_at === null || row.status === 'failed' || retried.has(resultKeyOf(row))) continue;
      if (row.started_at >= stopMs) {
        if (row.status === 'passed') run.passed_tests -= 1;
        if (row.status === 'skipped') run.skipped_tests -= 1;
        markDidNotRun(row, 'max-failures', null);
        run.did_not_run_tests += 1;
        unreached.add(row.id);
        continue;
      }
      if (row.started_at + row.duration <= stopMs) continue;
      // In flight at the stop: cut there.
      if (row.status === 'passed') run.passed_tests -= 1;
      inFlight++;
      row.status = 'interrupted';
      row.duration = stopMs - row.started_at;
      row.attempts = JSON.stringify([
        { retry: 0, status: 'interrupted', duration: row.duration, startedAt: row.started_at },
      ]);
      row.steps = row.steps
        .filter((step) => step.startTime < stopMs)
        .map((step) => ({ ...step, duration: Math.min(step.duration, stopMs - step.startTime) }));
      const slowest = row.steps.reduce((x, y) => (y.duration > x.duration ? y : x), row.steps[0]);
      row.slowest_step = slowest?.title ?? null;
      row.slowest_step_duration = slowest?.duration ?? null;
      row.step_events = row.step_events
        ? buildSeedStepEvents(row.started_at, row.duration, null, false, null, !row.browser?.viewport).stepEvents
        : null;
      row.wasted_time_ms = 0;
      row.console_logs = row.console_logs?.filter((entry) => entry.timestamp < stopMs) ?? null;
      for (const nr of requestsOf(row)) {
        if (nr.start_time >= stopMs) unreached.add(`request:${nr.id}`);
        else if (nr.start_time + (nr.duration ?? 0) > stopMs) setRequestDuration(nr, stopMs - nr.start_time);
      }
    }
    dropRequests(unreached);
    for (let k = NETWORK_REQUESTS.length - 1; k >= 0; k--) {
      if (unreached.has(`request:${NETWORK_REQUESTS[k].id}`)) NETWORK_REQUESTS.splice(k, 1);
    }
    if (inFlight === 0) {
      // No test was in flight: the first unreached test started on the lane that came free first, until the stop.
      const row = rows.filter((r) => r.status === 'didnotrun').sort((x, y) => x.id - y.id)[0];
      if (!row) throw new Error(`Run ${run.id}: it stopped with no test in flight and none unreached`);
      const laneEnds = new Map();
      for (const r of rows) {
        if (r.started_at === null || r.worker_index == null) continue;
        const key = `${r.shard_index ?? ''}|${r.worker_index}`;
        const end = r.started_at + r.duration + SEED_WORKER_GAP_MS;
        const lane = laneEnds.get(key);
        if (!lane || end > lane.end) laneEnds.set(key, { end, shard: r.shard_index ?? null, worker: r.worker_index });
      }
      const free = [...laneEnds.values()].sort((x, y) => x.end - y.end)[0];
      const duration = stopMs - free.end;
      if (duration < 1000) throw new Error(`Run ${run.id}: no lane was free a second before its run stopped`);
      row.status = 'interrupted';
      row.did_not_run_reason = null;
      row.blocked_by = null;
      row.started_at = free.end;
      row.created_at = free.end;
      row.duration = duration;
      row.worker_index = free.worker;
      row.shard_index = free.shard;
      row.attempts = JSON.stringify([{ retry: 0, status: 'interrupted', duration, startedAt: free.end }]);
      run.did_not_run_tests -= 1;
    }
    settleRunDuration(
      run,
      rows.filter((r) => r.started_at !== null),
    );
  }
}

// The interrupted tests have their final status: each run's signals can be read.
signalRegressions(TEST_RUNS);
const SIGNALED_RUN_IDS = new Set(TEST_RUNS.map((run) => run.id));

// ── Demo media (screenshots, trace, video, visual diff) ────────────────────
// Real binaries live in public/demo/{screenshots,traces,videos} (committed to
// the repo; regenerate with scripts/take-demo-screenshots.mjs and
// scripts/record-demo-media.mjs). Each failure story declares its themed
// evidence files; they are wired to the MOST RECENT failing execution of each
// member case — max(test_runs_cases.id), matching how the cluster detail
// handler picks its evidence row (`recentTestRunsCaseId` in
// shared/handlers/failure-clusters.ts).

const ATTACHMENTS = [];
let attachmentId = reportId;

function fileSize(relPath) {
  try {
    return statSync(new URL(`../public/${relPath}`, import.meta.url)).size;
  } catch {
    console.warn(`⚠ Missing ${relPath} — run the demo media scripts to regenerate it.`);
    return 0;
  }
}

function attach(trc, { type, subtype, label, relPath, metadata = undefined }) {
  ATTACHMENTS.push({
    id: attachmentId++,
    test_runs_case_id: trc.id,
    test_run_id: trc.test_run_id,
    type,
    subtype,
    label,
    path: relPath,
    size: fileSize(relPath),
    ...(metadata !== undefined ? { metadata } : {}),
    created_at: Math.floor(trc.started_at / 1000),
  });
}

/** The later of two runs by start time, for `reduce`: the passes number runs from the newest back. */
function laterRun(a, b) {
  return b.start_time > a.start_time || (b.start_time === a.start_time && b.id < a.id) ? b : a;
}

/** Most recent execution of a case, optionally filtered. */
function latestTrc(caseId, filter = () => true) {
  let best = null;
  for (const trc of TEST_RUNS_CASES) {
    if (trc.test_case_id !== caseId) continue;
    if (!filter(trc)) continue;
    if (!best || trc.started_at > best.started_at || (trc.started_at === best.started_at && trc.id > best.id))
      best = trc;
  }
  return best;
}

for (const story of FAILURE_STORIES) {
  const media = story.media ?? {};
  const memberCaseIds = story.failingCases.map((fc) =>
    caseIdByKey.get(`${story.projectId}\x00${story.specFile}\x00${fc.title}`),
  );

  // Each project the newest failing run of a member case ran it in took its screenshot.
  if (media.screenshot) {
    for (const caseId of memberCaseIds) {
      const latest = latestTrc(caseId, (t) => t.failure_cluster_id === story.clusterId);
      if (!latest) continue;
      const shots = TEST_RUNS_CASES.filter(
        (t) =>
          t.test_run_id === latest.test_run_id && t.test_case_id === caseId && t.failure_cluster_id === story.clusterId,
      ).sort((a, b) => a.started_at - b.started_at || a.id - b.id);
      for (const trc of shots) {
        attach(trc, {
          type: 'attachment',
          subtype: 'screenshot',
          label: 'image/png',
          relPath: `demo/screenshots/${media.screenshot}`,
        });
      }
    }
  }

  const anchorTrc = latestTrc(memberCaseIds[0], (t) => t.failure_cluster_id === story.clusterId);
  // The trace and the video are Chromium recordings (`record-demo-media.mjs`): in a project that runs Chromium, they
  // ride its Chromium execution.
  const runsChromium = DEMO_PROJECTS.find((p) => p.id === story.projectId).browsers.some(
    (b) => b.projectName === 'Chromium',
  );
  if (anchorTrc && (media.trace || media.video) && runsChromium && anchorTrc.browser_name !== 'Chromium') {
    throw new Error(`Story ${story.key}: its newest failure runs in ${anchorTrc.browser_name}, not in Chromium`);
  }
  if (anchorTrc && media.trace) {
    attach(anchorTrc, { type: 'trace', subtype: 'trace', label: 'trace', relPath: `demo/traces/${media.trace}` });
  }
  if (anchorTrc && media.video) {
    attach(anchorTrc, {
      type: 'attachment',
      subtype: 'video',
      label: 'video/webm',
      relPath: `demo/videos/${media.video}`,
    });
  }
}

// The discount test's newest flaky run kept a trace of both attempts, as `trace: 'on'` keeps them: the Attempts tab
// compares what its assertion's call log said on each (`record-demo-media.mjs` records both).
if (FLAKE_DEMO.tracedAttempts?.failed) {
  const { failed, passed } = FLAKE_DEMO.tracedAttempts;
  attach(failed, {
    type: 'trace',
    subtype: 'trace',
    label: 'trace',
    relPath: 'demo/traces/cart-discount-failed-attempt.zip',
  });
  attach(passed, { type: 'trace', subtype: 'trace', label: 'trace', relPath: 'demo/traces/cart-discount-retry.zip' });
}

// Screenshots on a few PASSING executions, so evidence isn't failure-only and
// the visual diff has a real baseline execution to point at. An entry's `name`
// is the attachment name the test gave it (Playwright's `screenshot` without).
const PASSING_SCREENSHOTS = [
  {
    file: 'checkout-order-confirmed.png',
    projectId: 1,
    specFile: 'tests/checkout/checkout.spec.ts',
    title: 'should complete checkout with credit card',
  },
  {
    file: 'checkout-form-filled.png',
    projectId: 1,
    specFile: 'tests/checkout/checkout.spec.ts',
    title: 'should complete checkout with PayPal',
  },
  {
    file: 'cart-summary.png',
    name:
      'Step 2: Add one wireless mouse and two USB-C cables, then open the cart page | Expected: The cart lists ' +
      'both items with their line prices ($24.00 and $18.00) and the total shows $42.00',
    projectId: 1,
    specFile: 'tests/checkout/cart.spec.ts',
    title: 'should display cart total correctly',
  },
  {
    file: 'mobile-form-keyboard.png',
    projectId: 4,
    specFile: 'tests/mobile/forms.spec.ts',
    title: 'Text input shows keyboard on focus',
  },
  { file: 'login-form.png', projectId: 5, specFile: 'tests/admin/login.spec.ts', title: 'signs in with SSO redirect' },
];
const passingShotTrcs = new Map(); // file → trc (for the visual-diff baseline below)
for (const shot of PASSING_SCREENSHOTS) {
  const caseId = caseIdByKey.get(`${shot.projectId}\x00${shot.specFile}\x00${shot.title}`);
  const trc = latestTrc(caseId, (t) => t.status === 'passed');
  if (trc) {
    attach(trc, {
      type: 'attachment',
      subtype: shot.name ?? 'screenshot',
      label: 'image/png',
      relPath: `demo/screenshots/${shot.file}`,
    });
    passingShotTrcs.set(shot.file, trc);
  }
}

// ── Demo visual diff ───────────────────────────────────────────────────────
// A real pixelmatch overlay comparing the checkout failure screenshot with the
// passing-state screenshot of the SAME page, generated here (same code path as
// the server) and written to public/demo/screenshots/. The metrics ride the
// files.metadata column so the demo router serves the visual-diff endpoint
// data-driven; the baseline pointers reference the real passing execution the
// baseline screenshot is attached to.
{
  const story = FAILURE_STORIES.find((s) => s.media?.visualDiffBaseline);
  const failingShot = story?.media.screenshot;
  const baselineShot = story?.media.visualDiffBaseline;
  const failingCaseId = story
    ? caseIdByKey.get(`${story.projectId}\x00${story.specFile}\x00${story.failingCases[0].title}`)
    : null;
  const failingTrc = failingCaseId ? latestTrc(failingCaseId, (t) => t.failure_cluster_id === story.clusterId) : null;
  const baselineTrc = baselineShot ? passingShotTrcs.get(baselineShot) : null;

  if (story && failingTrc && baselineTrc) {
    const failingRel = `demo/screenshots/${failingShot}`;
    const baselineRel = `demo/screenshots/${baselineShot}`;
    const overlayRel = 'demo/screenshots/visual-diff-checkout.png';
    try {
      const { default: sharp } = await import('sharp');
      const { default: pixelmatch } = await import('pixelmatch');

      const loadRaw = async (rel) => {
        const abs = new URL(`../public/${rel}`, import.meta.url);
        const { data, info } = await sharp(readFileSync(abs)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        return { data: new Uint8Array(data), width: info.width, height: info.height };
      };
      const failing = await loadRaw(failingRel);
      const baseline = await loadRaw(baselineRel);

      const width = Math.max(failing.width, baseline.width);
      const height = Math.max(failing.height, baseline.height);
      const pad = (img) => {
        if (img.width === width && img.height === height) return img.data;
        const out = new Uint8Array(width * height * 4);
        for (let y = 0; y < img.height; y++) {
          out.set(img.data.subarray(y * img.width * 4, (y + 1) * img.width * 4), y * width * 4);
        }
        return out;
      };
      const overlay = new Uint8Array(width * height * 4);
      const changedPixels = pixelmatch(pad(failing), pad(baseline), overlay, width, height, {
        threshold: 0.1,
        includeAA: false,
      });
      const overlayPng = await sharp(Buffer.from(overlay), { raw: { width, height, channels: 4 } })
        .png()
        .toBuffer();
      // Write beside the other seed artifacts so concurrent generators (e.g. the
      // unit tests) stay inside their PIWI_DEMO_SEED_OUTPUT_DIR instead of
      // rewriting the committed binary.
      const visualDiffPath = join(OUTPUT_DIR, 'screenshots/visual-diff-checkout.png');
      mkdirSync(dirname(visualDiffPath), { recursive: true });
      writeFileSync(visualDiffPath, overlayPng);

      ATTACHMENTS.push({
        id: attachmentId++,
        test_runs_case_id: failingTrc.id,
        test_run_id: failingTrc.test_run_id,
        type: 'visual-diff',
        subtype: 'overlay',
        label: 'Visual diff vs last pass',
        path: overlayRel,
        size: overlayPng.length,
        metadata: {
          changedPixels,
          changedPixelRatio: Math.round((changedPixels / (width * height)) * 10000) / 10000,
          width,
          height,
          dimensionMismatch: failing.width !== baseline.width || failing.height !== baseline.height,
          baselineTestRunsCaseId: baselineTrc.id,
          baselineRunId: baselineTrc.test_run_id,
          failingPath: failingRel,
          baselinePath: baselineRel,
        },
        created_at: Math.floor(failingTrc.started_at / 1000),
      });
    } catch (error) {
      console.warn(`⚠ Could not generate the demo visual diff: ${error}`);
    }
  }
}

// A test attaches a named screenshot on every run that reaches it, so a named entry also rides
// the older passing executions of its test, under the same name. They are attached last so the
// ids of every other attachment don't depend on how many there are.
for (const shot of PASSING_SCREENSHOTS) {
  if (!shot.name) continue;
  const newest = passingShotTrcs.get(shot.file);
  const caseId = caseIdByKey.get(`${shot.projectId}\x00${shot.specFile}\x00${shot.title}`);
  const older = TEST_RUNS_CASES.filter((t) => t.test_case_id === caseId && t.status === 'passed' && t !== newest);
  for (const trc of older.sort((a, b) => b.id - a.id)) {
    attach(trc, {
      type: 'attachment',
      subtype: shot.name,
      label: 'image/png',
      relPath: `demo/screenshots/${shot.file}`,
    });
  }
}

// The newest run of the first project keeps a video on each test its Chromium project ran in at most 6 s on its
// first attempt, as a suite that records every test of that project does, so the run page's Video tab has reels on
// several worker lanes; the Pay timeout's failure there keeps its story's video (above). The other tests keep none,
// which shows the tests a reel steps over. Attached last for the same reason. Each short test plays its own clip,
// recorded in Chromium by `scripts/record-demo-media.mjs`.
{
  const run = TEST_RUNS.find((r) => r.project_id === 1);
  const MAX_CLIP_TEST_MS = 6000;
  const recorded = TEST_RUNS_CASES.filter(
    (t) =>
      t.test_run_id === run?.id &&
      t.browser_name === 'Chromium' &&
      (t.status === 'passed' || t.status === 'failed') &&
      (t.retries ?? 0) === 0 &&
      t.duration <= MAX_CLIP_TEST_MS,
  );
  for (const trc of recorded) {
    const { title } = caseById.get(trc.test_case_id);
    const clip = TEST_CLIPS[1][title];
    if (!clip) throw new Error(`The Video tab's run records "${title}": record its clip in record-demo-media.mjs`);
    attach(trc, { type: 'attachment', subtype: 'video', label: 'video/webm', relPath: `demo/videos/${clip}` });
  }
}

// ── Build failure_clusters rows ────────────────────────────────────────────

// Runs are generated newest-first (index 0 is the newest, ids descend as time
// advances), so the first row encountered holds the project's *newest* run and
// the last row its *oldest* — despite the loop-order names below.
const newestRunByProject = {};
const oldestRunByProject = {};
for (const run of TEST_RUNS) {
  if (!(run.project_id in newestRunByProject)) newestRunByProject[run.project_id] = run.id;
  oldestRunByProject[run.project_id] = run.id;
}

const CLUSTER_TRIAGE = {
  1: {
    status: 'open',
    triage_note:
      'Root cause identified: the new payment-provider SDK delays the price quote on loaded CI runners, and the Pay click gives up before the quote resolves. The diagnosed wait for the quote is still to land.',
  },
  3: {
    status: 'open',
    triage_note:
      'Investigating — the auth service returns 500 on valid logins since the auth-flow refactor. Server logs show a null dereference in the login handler; fix in review.',
  },
  4: {
    status: 'resolved',
    triage_note:
      'The status update stopped rejecting a transition it does not allow once payment capture moved to the webhook. It answers 409 again, and the test has passed on every run since.',
  },
  6: {
    status: 'ignored',
    triage_note:
      'Known issue — three buttons match the unscoped role query on the gallery page. The page intentionally demos multiple variants; the spec needs a name-scoped locator. Not an app bug.',
  },
  10: {
    status: 'resolved',
    triage_note:
      'The users API takes its page size from its deployment settings, which set it to 25 again, and the count assertion has passed on every run since. The code default is still 50: the diagnosed patch changes it.',
  },
};

/** When a run ended, in seconds. */
function runEndSec(runId) {
  const run = TEST_RUNS.find((r) => r.id === runId);
  return run.start_time + Math.ceil(run.duration / 1000);
}

/** The clusters the seed stores a completed diagnosis of, made before any fix of theirs landed. */
const DIAGNOSED_CLUSTERS = new Set([1, 3, 6, 7, 10]);

/** The statuses a test fails with. */
const FAIL_STATUSES = ['failed', 'timedOut', 'timedout'];

const verifiesFixes = (run) => !NOT_VERIFYING_ORIGINS.has(run.origin) && !run.metadata?.incident;

/** A project's runs in the order the server reads them: by start time, then by id (`runStartedAfter`). */
const runsInOrder = (projectId) =>
  TEST_RUNS.filter((run) => run.project_id === projectId).sort((a, b) => a.start_time - b.start_time || a.id - b.id);

/** The Playwright projects a run's config lists (`configuredProjectNames`): null when its metadata names none. */
function configuredProjectNames(run) {
  const names = (run.metadata?.htmlReport?.projects ?? []).map((p) => p?.name).filter((n) => typeof n === 'string');
  return names.length > 0 ? new Set(names) : null;
}

/**
 * The projects the configured-projects pass will record for a run, before it runs: the projects of its executions.
 * The replay over the final runs reads what it recorded, and must agree.
 */
const projectsToBeConfigured = (run, rows) => {
  const names = new Set(rows.map((row) => row.browser_name).filter(Boolean));
  return names.size > 0 ? names : null;
};

/** Each run's executions, by run id. */
function executionsByRunOf(rows) {
  const byRun = new Map();
  for (const row of rows) {
    const list = byRun.get(row.test_run_id);
    if (list) list.push(row);
    else byRun.set(row.test_run_id, [row]);
  }
  return byRun;
}

/**
 * Each test's passed or failed outcome per Playwright project in a run, keyed `case|project`, read as `testOutcomes`
 * (`shared/utils/test-counts.ts`) reads it: the final attempt of each repetition, failed when one of them failed.
 */
function runTestOutcomes(rows) {
  const finals = new Map();
  for (const row of rows) {
    const key = `${row.test_case_id}|${row.browser_name ?? ''}|${row.repeat_each_index ?? 0}`;
    const kept = finals.get(key);
    if (!kept || (row.retries ?? 0) >= (kept.retries ?? 0)) finals.set(key, row);
  }
  const outcomes = new Map();
  for (const row of finals.values()) {
    if (row.status !== 'passed' && !FAIL_STATUSES.includes(row.status)) continue;
    const key = `${row.test_case_id}|${row.browser_name ?? ''}`;
    if (outcomes.get(key) !== 'failed') outcomes.set(key, row.status === 'passed' ? 'passed' : 'failed');
  }
  return outcomes;
}

/**
 * What a run says about one test of a cluster, as `verdictHere` in `server/utils/fix-verification.ts` reads it: it
 * holds when it passed in each project of the run's config it last failed in, is unproven when the run did not run it
 * or it failed in one of them, and silent when the run ran it only in other projects.
 */
function fixTestVerdict(configured, outcomes, caseId, failedIn) {
  const ofCase = [...outcomes].filter(([key]) => key.startsWith(`${caseId}|`));
  if (ofCase.length === 0) return 'unproven';
  const outcomeIn = (project) => outcomes.get(`${caseId}|${project}`);
  const listed = [...failedIn.projects].filter((project) => configured == null || configured.has(project));
  const ran = listed.filter((project) => outcomeIn(project) != null);
  if (ran.some((project) => outcomeIn(project) !== 'passed')) return 'unproven';
  if (failedIn.anyProject || listed.length === 0) {
    return ofCase.some(([, outcome]) => outcome === 'passed') ? 'holds' : 'unproven';
  }
  return ran.length > 0 ? 'holds' : 'silent';
}

/**
 * A cluster's fixes as the server records them (`server/utils/fix-verification.ts`), replayed over its project's runs
 * in time order with the server's own verdicts (`shared/fix-verification-rule.ts`). A run fix verification reads lands
 * a fix when every test the cluster failed holds there, it started after the cluster was last seen, and it ran at
 * another commit on the failure's branch or the default one; at the same commit it is flake evidence. A flaky cluster
 * (that evidence, a retry pass, or a failure that came back after an unidentified fix) lands one after `FLAKY_FIX_RUNS`
 * quiet runs in a row, dated at the first of them, unless the diagnosed file changed. The fix is
 * diagnosis-verified when the range's commits changed a file the diagnosis patched, else stopped-failing. A failure
 * after the fix, on its branch or the default one, regresses it, and a later quiet run can land another. Each landing
 * keeps the range's changed files and the cluster's tests for what the server records beside it.
 */
function replayFixVerification({ projectId, clusterId, diagnosedFiles }, executionsByRun, configuredProjects) {
  const repo = SCM_REPOS[projectId];
  const defaultBranch = repo?.defaultBranch ?? 'main';
  const shaIndex = (sha) => repo?.commits.findIndex((c) => c.sha === sha) ?? -1;
  const failedIn = new Map();
  const landings = [];
  let lastSeen = null;
  let fix = null;
  let landedAs = null;
  let verification = null;
  let regressedIn = null;
  let flakeEvidence = null;
  let retryPassed = false;
  // The runs in a row since the last failure that passed every test of the cluster at the first attempt, by branch.
  let quietRuns = new Map();
  const passedOnRetry = (row) => row.status === 'passed' && (row.passed_after_failure ?? row.retries > 0);
  for (const run of runsInOrder(projectId)) {
    const rows = executionsByRun.get(run.id) ?? [];
    const member = rows.filter((row) => row.failure_cluster_id === clusterId);
    const failing = member.some((row) => FAIL_STATUSES.includes(row.status));
    // A run from an editor, or one fix verification never reads but an incident, moves no cluster's runs
    // (`cluster-occurrences`).
    const counts = run.origin !== 'editor' && !NOT_VERIFYING_ORIGINS.has(run.origin);
    if (failing && (counts || !lastSeen)) {
      lastSeen = run;
      quietRuns = new Map();
    }
    const eligible = verifiesFixes(run);
    // Per test, the projects it failed in at its latest failing run, a run fix verification reads first.
    for (const row of member) {
      let kept = failedIn.get(row.test_case_id);
      if (!kept || (eligible && !kept.eligible) || (eligible === kept.eligible && kept.run !== run)) {
        failedIn.set(row.test_case_id, (kept = { run, eligible, projects: new Set(), anyProject: false }));
      } else if (kept.run !== run) continue;
      if (row.browser_name) kept.projects.add(row.browser_name);
      else kept.anyProject = true;
    }
    if (!eligible) continue;
    const sameResult = (row, other) =>
      row.test_case_id === other.test_case_id && (row.browser_name ?? '') === (other.browser_name ?? '');
    if (rows.some((row) => passedOnRetry(row) && member.some((other) => sameResult(row, other)))) retryPassed = true;
    const outcomes = runTestOutcomes(rows);
    const configured = configuredProjects(run, rows);
    const verdicts = [...failedIn].map(([caseId, failed]) => fixTestVerdict(configured, outcomes, caseId, failed));
    const holdsHere = !verdicts.includes('unproven') && verdicts.includes('holds');
    if (lastSeen && lastSeen !== run) {
      const answers = (row) => {
        const failed = failedIn.get(row.test_case_id);
        const listed = [...(failed?.projects ?? [])].filter((name) => configured == null || configured.has(name));
        return failed != null && (failed.anyProject || listed.length === 0 || listed.includes(row.browser_name));
      };
      const broken = rows.some((row) => answers(row) && (FAIL_STATUSES.includes(row.status) || passedOnRetry(row)));
      if (broken) quietRuns.delete(run.branch);
      else if (holdsHere && run.commit_sha !== lastSeen.commit_sha) {
        quietRuns.set(run.branch, [...(quietRuns.get(run.branch) ?? []), run]);
      }
    }
    if (failing && fix && verification !== 'regressed') {
      const verdict = classifyFailingRun({ runBranch: run.branch, fixBranch: fix.branch, defaultBranch });
      if (verdict === 'regression') {
        verification = 'regressed';
        regressedIn = run;
      }
    }
    if (!lastSeen || lastSeen === run || (fix && verification !== 'regressed')) continue;
    if (!holdsHere) continue;
    const quiet = classifyQuietRun({
      runBranch: run.branch,
      runCommit: run.commit_sha,
      failedBranch: lastSeen.branch,
      failedCommit: lastSeen.commit_sha,
      defaultBranch,
    });
    if (quiet === 'same-commit') {
      flakeEvidence = run;
      continue;
    }
    if (quiet === 'other-branch') continue;
    const from = shaIndex(lastSeen.commit_sha);
    const to = shaIndex(run.commit_sha);
    const range = from >= 0 && to >= 0 && to < from ? repo.commits.slice(to, from) : null;
    const changedFiles = range ? [...new Set(range.flatMap((c) => c.files.map((file) => file.filename)))] : null;
    const touched = changedFiles?.some((file) => diagnosedFiles.some((d) => samePath(file, d))) ?? false;
    // A flaky cluster's tests pass by accident: without the diagnosed change, it takes several quiet runs in a row.
    const cameBack = verification === 'regressed' && landedAs !== 'diagnosis-verified';
    const accidental = !touched && (flakeEvidence != null || cameBack || retryPassed);
    const inARow = quietRuns.get(run.branch) ?? [];
    if (accidental && inARow.length < FLAKY_FIX_RUNS) continue;
    fix = accidental ? inARow.at(-FLAKY_FIX_RUNS) : run;
    landedAs = touched ? 'diagnosis-verified' : 'stopped-failing';
    verification = landedAs;
    regressedIn = null;
    landings.push({ run, landedAs, accidental, range, changedFiles, caseIds: [...failedIn.keys()] });
  }
  // Only the diagnosis identifies a fix here, and only an identified fix names its commit.
  const fixIdentified = fix ? Number(landedAs === 'diagnosis-verified') : null;
  const fixCommit = fixIdentified ? fix.commit_sha : null;
  return { fix, fixCommit, fixIdentified, landedAs, verification, regressedIn, flakeEvidence, landings };
}

/** The cluster a story's fix is replayed for, with the files its diagnosis patched. */
const storyFixInput = (story) => ({
  projectId: story.projectId,
  clusterId: story.clusterId,
  diagnosedFiles: DIAGNOSED_CLUSTERS.has(story.clusterId) ? [story.diagnosis.fix.file] : [],
});

/**
 * The resolution columns of a story cluster, from `replayFixVerification`: dated as the server records a fix, at its
 * landing run's start, with the time to resolution running from the start of the run the cluster was first seen in.
 * `CLUSTER_FIXES` names the outcome each story is built for; a replay that ends elsewhere fails the generation.
 */
function buildClusterFix(story, stats) {
  const replay = replayFixVerification(storyFixInput(story), executionsByRunId, projectsToBeConfigured);
  const expected = CLUSTER_FIXES[story.clusterId]?.verification ?? null;
  if (replay.verification !== expected) {
    throw new Error(
      `Cluster ${story.clusterId}: its runs record ${replay.verification} where the story expects ${expected}`,
    );
  }
  if (!replay.fix) return { replay, flake_evidence_run_id: replay.flakeEvidence?.id ?? null };
  return {
    replay,
    fix_landed_run_id: replay.fix.id,
    fix_landed_at: replay.fix.start_time,
    fix_commit: replay.fixCommit,
    fix_identified: replay.fixIdentified,
    time_to_resolution_ms: replay.fix.start_time * 1000 - stats.firstStartMs,
    fix_verification: replay.verification,
    flake_evidence_run_id: replay.flakeEvidence?.id ?? null,
  };
}

const executionsByRunId = executionsByRunOf(TEST_RUNS_CASES);

// Semantic vectors for a single pair so the demo shows "Fixed before": the open
// cluster 9 (a report export that never becomes visible) resembles the resolved
// cluster 10 (a table assertion whose failures stopped). Both carry the same
// model+recipe tag and near-parallel vectors, so their cosine clears the memory
// threshold even though their error text differs. Everything else uses the
// deterministic fingerprint path with no vector.
const DEMO_EMBED_TAG = 'text-embedding-3-small#v3';
const DEMO_CLUSTER_EMBEDDINGS = {
  10: [0.91, 0.12, 0.44, 0.21, 0.68, 0.33, 0.52, 0.6],
  9: [0.62, 0.4, 0.52, 0.34, 0.5, 0.48, 0.47, 0.44],
};

// What each cluster's runs record about its fix, by cluster id.
const CLUSTER_FIX_REPLAYS = new Map();
for (const story of FAILURE_STORIES) {
  const stats = clusterStats[story.clusterId];
  const fp = storyFingerprints.get(story.clusterId);
  const triage = CLUSTER_TRIAGE[story.clusterId] || {};
  const embedding = DEMO_CLUSTER_EMBEDDINGS[story.clusterId];
  const createdAt = stats.firstStartMs ? Math.floor(stats.firstStartMs / 1000) : ts('2025-04-20T09:00:00');
  const { replay, ...fix } = buildClusterFix(story, stats);
  CLUSTER_FIX_REPLAYS.set(story.clusterId, replay);
  // A fix that landed diagnosis-verified resolves an open cluster and its regression reopens it, each adding the line
  // the server writes to the note. A cluster its triage resolves was resolved a few hours after its fix landed, and
  // failed no more.
  const autoResolved = replay.landedAs === 'diagnosis-verified' && (triage.status ?? 'open') === 'open';
  if (triage.status === 'resolved' && replay.regressedIn) {
    throw new Error(`Cluster ${story.clusterId}: a person resolved it, but its fix regressed`);
  }
  const reopened = autoResolved && replay.regressedIn !== null;
  const status = reopened ? 'open' : autoResolved ? 'resolved' : triage.status || 'open';
  const systemLines = [
    autoResolved ? `Resolved automatically: diagnosis verified in run #${replay.fix.id}` : null,
    reopened ? `Reopened automatically: regressed in run #${replay.regressedIn.id}` : null,
  ];
  const triageNote = [triage.triage_note, ...systemLines].filter(Boolean).join('\n') || null;
  // Recording a fix stamps the cluster as its landing run ends; a person resolves it a few hours later.
  const fixRecordedAt = fix.fix_landed_run_id ? runEndSec(fix.fix_landed_run_id) : null;
  const updatedAt =
    status === 'resolved' && fixRecordedAt
      ? fixRecordedAt + (autoResolved ? 0 : 3 * 3600)
      : Math.max(stats.lastStartMs ? Math.floor(stats.lastStartMs / 1000) : createdAt, fixRecordedAt ?? 0);
  FAILURE_CLUSTERS.push({
    id: story.clusterId,
    project_id: story.projectId,
    fingerprint: fp.fingerprint,
    signature: fp.signature,
    error_type: fp.errorType,
    selector: fp.selector,
    sample_error: story.failingCases[0].error,
    status,
    triage_note: triageNote,
    // A cluster that never fired falls back to the project's run span: first
    // seen = oldest run (highest id), last seen = newest run (lowest id).
    first_seen_run_id: stats.firstRunId ?? oldestRunByProject[story.projectId],
    last_seen_run_id: stats.lastRunId ?? newestRunByProject[story.projectId],
    occurrences: stats.occurrences || 1,
    ...fix,
    ...(embedding ? { embedding: JSON.stringify(embedding), embedding_model: DEMO_EMBED_TAG } : {}),
    // Announced by the CI run that first failed into it.
    announced_at: createdAt,
    created_at: createdAt,
    updated_at: updatedAt,
  });
}

// ── Demo inbox state — assignee + snooze so the inbox queues are exercisable ──
// The failure inbox's Mine queue matches the signed-in user. The QA personas
// triage the open clusters, and the default demo user (Avery) took one, so the
// identity the demo opens as has a row in that queue. One open
// cluster is snoozed "until it recurs" so the snooze state, its "Unsnooze"
// action on the cluster page, and the fact that a snoozed cluster leaves every
// queue are all demonstrable. A far-future deadline keeps it snoozed regardless
// of the time-shift applied to the rest of the seed.
{
  const clusterById = new Map(FAILURE_CLUSTERS.map((c) => [c.id, c]));
  const assignMine = clusterById.get(7);
  if (assignMine) assignMine.assignee = DEFAULT_DEMO_USER.name;
  for (const [clusterId, persona] of [
    [1, DEMO_QA_LEAD],
    [2, DEMO_QA_ENGINEER],
    [8, DEMO_QA_LEAD],
    [11, DEMO_QA_ENGINEER],
  ]) {
    const cluster = clusterById.get(clusterId);
    if (cluster.status !== 'open') throw new Error(`Cluster ${clusterId} is not open to assign`);
    cluster.assignee = persona.name;
  }
  const snoozed = clusterById.get(9);
  if (snoozed) {
    snoozed.snoozed_until = Math.floor(Date.UTC(9999, 0, 1) / 1000);
    snoozed.snooze_mode = 'until-recurs';
  }
}

// ── Demo merge suggestions ─────────────────────────────────────────────────
// Two pending pairs (one LLM-judged, one embedding) so the list and both
// actions are exercisable, plus one rejected pair that demonstrates a
// dismissed suggestion. Each pair shares a project; cluster_a_id <
// cluster_b_id as the unique pair index requires.
// Each pair is suggested an hour after the later of its two clusters first failed; the rejected one was dismissed a
// day later.
const suggestedAt = (a, b) =>
  Math.floor(Math.max(clusterStats[a].firstStartMs, clusterStats[b].firstStartMs) / 1000) + 3600;
const MERGE_SUGGESTIONS = [
  {
    id: 1,
    project_id: 4,
    cluster_a_id: 7,
    cluster_b_id: 11,
    score: 0.87,
    method: 'llm',
    llm_confidence: 'medium',
    llm_reason:
      'Both started failing at the commit that added the full-bleed hero image: the landing page load and the delivery form both wait on the same slow page.',
    status: 'pending',
    created_at: suggestedAt(7, 11),
    updated_at: suggestedAt(7, 11),
  },
  {
    id: 2,
    project_id: 3,
    cluster_a_id: 5,
    cluster_b_id: 6,
    score: 0.74,
    method: 'embedding',
    llm_confidence: null,
    llm_reason: null,
    status: 'pending',
    created_at: suggestedAt(5, 6),
    updated_at: suggestedAt(5, 6),
  },
  {
    id: 3,
    project_id: 1,
    cluster_a_id: 1,
    cluster_b_id: 2,
    score: 0.58,
    method: 'llm',
    llm_confidence: 'low',
    llm_reason:
      'One failure is a click timeout, the other a renamed field — different root-cause families despite sharing the checkout spec.',
    status: 'rejected',
    created_at: suggestedAt(1, 2),
    updated_at: suggestedAt(1, 2) + 86_400,
  },
];

// ── Demo quarantine ───────────────────────────────────────────────────────
// Every entry was quarantined on Apr 20 and keeps the project's newest run of
// that moment. The runs that started since count toward its release, once per
// run, which gives the tab the states it exists to tell apart: the search test
// passed in every one and has earned its way out, the pagination test holds a
// fix the Flake Lab verified (the experiments below), and the other two are
// part-way back, the discount code test still flaking. Without them the exit
// ramp looks like a list that only grows.
const QUARANTINED_TESTS = [];
{
  const quarantinedAt = ts('2025-04-20T09:00:00');
  /** The project's newest run that started before the quarantine. */
  const newestRunBefore = (projectId) =>
    TEST_RUNS.filter((run) => run.project_id === projectId && run.start_time < quarantinedAt).reduce(
      (newest, run) => (newest && newest.start_time >= run.start_time ? newest : run),
      null,
    )?.id ?? null;
  const quarantine = (projectId, testCaseId, reason, source, createdBy) =>
    QUARANTINED_TESTS.push({
      id: QUARANTINED_TESTS.length + 1,
      project_id: projectId,
      test_case_id: testCaseId,
      reason,
      source,
      quarantined_at_run_id: newestRunBefore(projectId),
      created_by: createdBy.id,
      created_at: quarantinedAt,
      released_at: null,
      released_reason: null,
    });

  const quarantineSpec = [
    {
      projectId: 1,
      reason: 'Passes on retry now and then: the cart loads slowly on CI.',
      source: 'manual',
      by: DEMO_QA_LEAD,
    },
    {
      projectId: 2,
      reason: 'Drops its connection to the search API now and then (socket hang up).',
      source: 'manual',
      by: DEMO_QA_ENGINEER,
    },
    {
      projectId: 3,
      reason: 'Fails now and then when the table rows load slowly.',
      source: 'manual',
      by: DEMO_QA_ENGINEER,
    },
  ];
  for (const spec of quarantineSpec) {
    const flaky = FLAKY_CASES[spec.projectId];
    if (!flaky) continue;
    const proj = DEMO_PROJECTS.find((candidate) => candidate.id === spec.projectId);
    const caseDef = proj?.cases.find((candidate) => candidate.title === flaky.title);
    if (!caseDef) continue;
    const caseId = caseIdByKey.get(`${spec.projectId}\x00${caseDef.file}\x00${caseDef.title}`);
    if (caseId) quarantine(spec.projectId, caseId, spec.reason, spec.source, spec.by);
  }

  // A quarantined test whose cluster's fix has verified — the inbox's
  // "Quarantine ready" queue: the failures stopped, so the quarantine is safe to
  // lift.
  {
    const story = FAILURE_STORIES.find((s) => s.clusterId === 10);
    const failing = story?.failingCases?.[0];
    const caseId = story && failing && caseIdByKey.get(`${story.projectId}\x00${story.specFile}\x00${failing.title}`);
    if (caseId) {
      quarantine(
        story.projectId,
        caseId,
        'Fails on the users table’s page size until the pagination fix lands.',
        'manual',
        DEMO_QA_LEAD,
      );
    }
  }
}

// ── Demo AI diagnoses ─────────────────────────────────────────────────────
// Five clusters ship with a stored diagnosis; the rest are intentionally left
// undiagnosed so a demo visitor can trigger a live (simulated) streaming
// diagnosis themselves. Patches and suspect commits come from the story
// fixtures, so `patchValidation` genuinely reports "applies" and every cited
// commit exists in the canned SCM history.

const storyFix = (clusterId) => {
  const story = FAILURE_STORIES.find((s) => s.clusterId === clusterId);
  return {
    description: story.diagnosis.fix.description,
    file: story.diagnosis.fix.file,
    code: null,
    patch: story.diagnosis.fix.patch,
  };
};
const storySuspect = (clusterId) => [FAILURE_STORIES.find((s) => s.clusterId === clusterId).suspectSha];

// Two-stage pipeline token accounting shared by all seeded diagnoses.
const demoPipeline = (input, output) => [
  {
    role: 'research',
    model: 'demo-research',
    inputTokens: Math.round(input * 0.6),
    outputTokens: 180,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
  },
  {
    role: 'diagnosis',
    model: 'demo-simulated',
    inputTokens: input,
    outputTokens: output,
    cacheCreationInputTokens: Math.round(input * 0.4),
    cacheReadInputTokens: Math.round(input * 0.5),
  },
];
// A patch that cleanly applies against the seeded source files (app/demo/demo-scm.ts).
const appliesPatch = { status: 'applies', filesChecked: 1, filesInPatch: 1, errors: [] };

/** A diagnosis is written shortly after its cluster's latest occurrence. */
// A diagnosis is dated from the cluster's last change, or, for a cluster a fix landed for, from 90 minutes before that
// fix, since the fix a diagnosis verified came after it; never before the cluster opened.
const diagnosisTs = (clusterId, minutes) => {
  const cluster = FAILURE_CLUSTERS.find((c) => c.id === clusterId);
  const base = cluster.fix_landed_at ? cluster.fix_landed_at - 90 * 60 : cluster.updated_at;
  return Math.max(base + minutes * 60, cluster.created_at + 5 * 60);
};

const FAILURE_DIAGNOSES = [
  {
    id: 1,
    cluster_id: 1,
    scope: 'cluster',
    status: 'completed',
    provider: 'demo',
    model: 'demo-simulated',
    category: 'infrastructure',
    confidence: 'high',
    summary:
      'Checkout Pay click times out: the Pay button stays disabled until the price quote answers, and on CI the quote takes 28 s, so the click is still waiting when the 30 s test timeout hits.',
    root_cause:
      'The Pay button stays disabled until POST /api/checkout/quote answers. On failing runs that request takes 28.4 s, so locator.click waits on a disabled button until the 30 000 ms test timeout interrupts it. The helper clicks without waiting for the quote, and the test has no time budget for a quote that slow. The suspect commit also gates the form on a third-party payment SDK, which adds to the wait on a loaded CI runner, so the failure comes and goes with CI load.',
    details: JSON.stringify({
      confidenceScore: 82,
      severity: 'high',
      affectedArea: 'checkout / payment',
      hypotheses: [
        {
          category: 'infrastructure',
          likelihood: 82,
          rootCause:
            'The checkout quote answers in 28 s on loaded CI runners; the Pay button stays disabled until then, so the click is still waiting when the 30 s test timeout hits.',
          evidence: [
            'POST /api/checkout/quote takes 28.4 s on failing runs [networkRequests]',
            'The call log shows the button resolved but disabled at click time [executionError]',
            'The console warns the quote is still pending after 20 s [console]',
          ],
        },
        {
          category: 'test-bug',
          likelihood: 38,
          rootCause: 'The payment helper clicks Pay without waiting for the quote response it depends on.',
          evidence: ['Nothing in fillPaymentDetails waits on the quote request before the click [testSource]'],
        },
      ],
      evidence: [
        'The test timeout interrupts locator.click in both affected tests [executionError]',
        'POST /api/checkout/quote takes 28.4 s on failing runs [networkRequests]',
        'The SCM diff gates the form on a third-party payment SDK [scmInvestigation]',
        'The full call stack from the trace pins the timeout inside the checkout flow helper [traceCallStack]',
        'Recurs on high-load CI runs [recurrenceFlakiness]',
      ],
      investigationSteps: [
        'Time POST /api/checkout/quote on a low-load runner to confirm CI load is the driver',
        'Check why the quote endpoint takes longer than 20 s under load',
      ],
      preventionTips: [
        'Wait on the request a control depends on (page.waitForResponse) before interacting with it',
        'Mark flows that wait on slow backend calls with test.slow() instead of raising the global timeout',
      ],
      suggestedFix: storyFix(1),
      patchValidation: appliesPatch,
      pipeline: demoPipeline(1240, 380),
      autoSelectedCommits: storySuspect(1),
      selectedCommitShas: null,
      additionalContext: null,
    }),
    error: null,
    input_tokens: 1984,
    output_tokens: 560,
    duration_ms: 2850,
    created_at: diagnosisTs(1, 42),
    updated_at: diagnosisTs(1, 42),
  },
  {
    id: 2,
    cluster_id: 3,
    scope: 'cluster',
    status: 'completed',
    provider: 'demo',
    model: 'demo-simulated',
    category: 'app-bug',
    confidence: 'high',
    summary: 'POST /auth/login returns HTTP 500 — the login handler dereferences a null user after the auth refactor.',
    root_cause:
      'The assertion fails because the endpoint responds 500 instead of 200. A recent auth refactor changed verifyCredentials to return null (rather than throw) for a missing user, and the login handler then reads user.id on the null path — an unhandled exception that surfaces as a 500.',
    details: JSON.stringify({
      confidenceScore: 90,
      severity: 'blocker',
      affectedArea: 'authentication / login',
      hypotheses: [
        {
          category: 'app-bug',
          likelihood: 90,
          rootCause:
            'The login handler dereferences a null user after the auth refactor, throwing and returning HTTP 500.',
          evidence: [
            'Expected 200 / Received 500 in two separate auth test cases [executionError]',
            'Backend server logs show an unhandled TypeError on the request [serverLogs]',
            'The failure started after the auth refactor commit [scmInvestigation]',
          ],
        },
      ],
      evidence: [
        'Received 500 where 200 was expected across two auth tests [executionError]',
        'Server logs capture the 5xx and the null-dereference stack on the failing request [serverLogs]',
        'Began appearing after the "simplify auth flow" commit [scmInvestigation]',
      ],
      investigationSteps: [
        'Inspect the server stack trace behind the 500 on POST /auth/login',
        'Confirm the null-user branch in the refactored handler',
      ],
      preventionTips: [
        'Add integration tests that exercise the auth endpoint with missing/invalid users',
        'Add error monitoring on 5xx responses for the /auth/login route',
      ],
      suggestedFix: storyFix(3),
      patchValidation: appliesPatch,
      pipeline: demoPipeline(980, 310),
      autoSelectedCommits: storySuspect(3),
      selectedCommitShas: null,
      additionalContext: null,
    }),
    error: null,
    input_tokens: 1568,
    output_tokens: 490,
    duration_ms: 2100,
    created_at: diagnosisTs(3, 35),
    updated_at: diagnosisTs(3, 35),
  },
  {
    id: 3,
    cluster_id: 6,
    scope: 'cluster',
    status: 'completed',
    provider: 'demo',
    model: 'demo-simulated',
    category: 'test-flakiness',
    confidence: 'medium',
    summary:
      "Strict-mode violation — getByRole('button') matches multiple button variants rendered on the components page.",
    root_cause:
      "getByRole('button') resolves to 3 elements because the components page now renders primary, disabled and loading variants side by side (added in a recent commit). Playwright's strict mode throws on the ambiguous match; the locator needs scoping by name or container.",
    details: JSON.stringify({
      confidenceScore: 66,
      severity: 'medium',
      affectedArea: 'UI components / button',
      hypotheses: [
        {
          category: 'test-bug',
          likelihood: 66,
          rootCause:
            "getByRole('button') matches 3 rendered button variants; the locator must be scoped by name or container.",
          evidence: [
            'Strict-mode violation resolving to multiple elements [executionError]',
            'The ARIA snapshot shows several button nodes on the page [ariaSnapshot]',
            'Locator healing offers a scoped, higher-stability alternative [locatorHealing]',
          ],
        },
      ],
      evidence: [
        'Deterministic strict-mode violation, not intermittent [recurrenceFlakiness]',
        'Three button elements rendered by design (primary, disabled, loading) [ariaSnapshot]',
        'A name-scoped locator disambiguates the match [locatorHealing]',
      ],
      investigationSteps: [
        'Confirm the page intentionally renders multiple button variants',
        'Pick a scoping strategy (name filter or container) with the component owner',
      ],
      preventionTips: [
        'Scope locators to a container when multiple matches are expected',
        'Add data-testid attributes to disambiguate similar components',
      ],
      suggestedFix: storyFix(6),
      patchValidation: appliesPatch,
      pipeline: demoPipeline(870, 290),
      autoSelectedCommits: storySuspect(6),
      selectedCommitShas: null,
      additionalContext: null,
    }),
    error: null,
    input_tokens: 1392,
    output_tokens: 470,
    duration_ms: 1950,
    created_at: diagnosisTs(6, 55),
    updated_at: diagnosisTs(6, 55),
  },
  {
    id: 4,
    cluster_id: 7,
    scope: 'cluster',
    status: 'completed',
    provider: 'demo',
    model: 'demo-simulated',
    category: 'infrastructure',
    confidence: 'high',
    summary:
      'Mobile page navigation times out — page.goto exceeds 30s on Mobile Safari because the landing page ships a heavy hero image.',
    root_cause:
      'page.goto exceeds the 30 000 ms navigation timeout during the initial load. A recent commit added a full-bleed, unoptimized hero image; on throttled mobile CI networks the load never completes inside the default timeout.',
    details: JSON.stringify({
      confidenceScore: 78,
      severity: 'high',
      affectedArea: 'mobile navigation',
      hypotheses: [
        {
          category: 'infrastructure',
          likelihood: 78,
          rootCause: 'Heavy unoptimized assets push mobile page load past the goto timeout on CI networks.',
          evidence: [
            'Timeout occurs on the main navigation load, not a later interaction [executionError]',
            'Only affects the Mobile Safari browser profile [browserDistribution]',
          ],
        },
        {
          category: 'environment',
          likelihood: 34,
          rootCause: 'CI network throttling specific to the mobile project profile.',
          evidence: ['The hero image request alone takes ~28s on failing runs [networkRequests]'],
        },
      ],
      evidence: [
        'page.goto TimeoutError on the main navigation load [executionError]',
        'Only the Mobile Safari profile is affected [browserDistribution]',
        'The SCM diff adds a large full-bleed hero image [scmInvestigation]',
      ],
      investigationSteps: [
        'Measure page weight and largest-contentful-paint on the mobile profile',
        'Compare goto timing on local mobile emulation vs CI',
      ],
      preventionTips: [
        'Set browser-specific navigation timeouts via Playwright config projects',
        'Optimize landing-page assets for mobile (responsive images, lazy-loading)',
      ],
      suggestedFix: storyFix(7),
      patchValidation: appliesPatch,
      pipeline: demoPipeline(1100, 340),
      autoSelectedCommits: storySuspect(7),
      selectedCommitShas: null,
      additionalContext: null,
    }),
    error: null,
    input_tokens: 1760,
    output_tokens: 520,
    duration_ms: 2650,
    created_at: diagnosisTs(7, 48),
    updated_at: diagnosisTs(7, 48),
  },
  {
    id: 5,
    cluster_id: 10,
    scope: 'cluster',
    status: 'completed',
    provider: 'demo',
    model: 'demo-simulated',
    category: 'app-bug',
    confidence: 'high',
    summary:
      'Users table renders 51 rows instead of 26: 50 users under the header instead of 25, because server-driven pagination shipped with the API default page size.',
    root_cause:
      'The row-count assertion fails deterministically: the table renders 51 rows, the header plus 50 users, where the test expects 26, the header plus 25, because the users endpoint now returns 50 rows per page. The server-driven pagination change replaced the dashboard page size (25) with the API default (50), so the table renders two pages worth of rows and the test correctly catches the regression.',
    details: JSON.stringify({
      confidenceScore: 88,
      severity: 'medium',
      affectedArea: 'users table / pagination',
      hypotheses: [
        {
          category: 'app-bug',
          likelihood: 88,
          rootCause:
            'ListUsers now pages with DefaultPageSize, 50, when the request names no pageSize, and the users table sends none, so it gets 50 rows instead of the 25 it shows.',
          evidence: [
            'Expected 26 rows (header + 25), received 51: exactly two pages plus the header [executionError]',
            'The users API request returns 50 records [networkRequests]',
            'The failing test ran 3 of the 7 changed lines, UsersEndpoints.cs 40 to 42: the ListUsers statements that size, fetch and return the page [suspectLines]',
            'The pagination change shipped in the suspect commit [scmInvestigation]',
          ],
        },
        {
          category: 'test-bug',
          likelihood: 20,
          rootCause: 'The new page size is intentional and the expected count is stale.',
          evidence: ['No product note accompanies the page-size change [scmInvestigation]'],
        },
      ],
      evidence: [
        'Deterministic 26-vs-51 row count mismatch [executionError]',
        'GET /api/users?page=1 returns 50 records on failing runs [networkRequests]',
        'The failing test ran 3 of the 7 changed lines, UsersEndpoints.cs 40 to 42, which page the query [suspectLines]',
        'The "server-driven pagination" commit pages ListUsers by DefaultPageSize 50 unless the request sends pageSize [scmInvestigation]',
      ],
      investigationSteps: [
        'Confirm the intended dashboard page size with the design system (table density assumes 25)',
        'Check other tables consuming the same endpoint for the same regression',
      ],
      preventionTips: [
        'Have the users table send the page size it renders instead of relying on the API default',
        'Assert on user-visible pagination controls in addition to raw row counts',
      ],
      suggestedFix: storyFix(10),
      patchValidation: appliesPatch,
      pipeline: demoPipeline(1010, 330),
      autoSelectedCommits: storySuspect(10),
      selectedCommitShas: null,
      additionalContext: null,
    }),
    error: null,
    input_tokens: 1620,
    output_tokens: 505,
    duration_ms: 2240,
    created_at: diagnosisTs(10, 38),
    updated_at: diagnosisTs(10, 38),
  },
];

// Diagnosis version history — a snapshot of an earlier, lower-confidence take on
// cluster 1 that the network capture of the slow price quote superseded. Powers
// the "previous versions" dropdown on the cluster diagnosis panel.
const FAILURE_DIAGNOSIS_VERSIONS = [
  {
    id: 1,
    diagnosis_id: 1,
    cluster_id: 1,
    scope: 'cluster',
    test_runs_case_id: null,
    status: 'completed',
    provider: 'demo',
    model: 'demo-simulated',
    category: 'test-bug',
    confidence: 'medium',
    summary: 'Earlier take: likely a missing explicit wait in the payment helper before the Pay click.',
    root_cause:
      'Initial assessment attributed the timeout purely to a missing explicit wait in the payment helper, before the network capture showed the 28 s price quote the Pay button waits on.',
    details: JSON.stringify({
      confidenceScore: 58,
      severity: 'medium',
      affectedArea: 'checkout / payment',
      hypotheses: [
        {
          category: 'test-bug',
          likelihood: 58,
          rootCause: 'The helper clicks the Pay button without waiting for it to become interactive.',
          evidence: ['No waitFor precedes the click [testSource]'],
        },
      ],
      evidence: ['Intermittent timeouts on locator.click [recurrenceFlakiness]'],
      investigationSteps: ['Check CI load at failure time'],
      preventionTips: ['Await the target before interacting'],
      suggestedFix: {
        description: 'Add an explicit wait before clicking the Pay button.',
        file: 'tests/helpers/payment.ts',
        code: null,
        patch: null,
      },
    }),
    error: null,
    input_tokens: 640,
    output_tokens: 210,
    duration_ms: 1700,
    context_sha: null,
    created_at: diagnosisTs(1, -540),
  },
];

// ── Entity links ────────────────────────────────────────────────────────────
const ENTITY_LINKS = [
  {
    id: 1,
    test_run_id: 1,
    test_runs_case_id: null,
    test_case_id: null,
    url: 'https://example.atlassian.net/browse/PROJ-123',
    provider: 'jira',
    key: 'PROJ-123',
    title: 'Checkout flow improvements',
    status_text: null,
    status_color: null,
    metadata: null,
    unfurled_at: null,
    created_by: null,
    // entity_links.created_at/updated_at are timestamp_ms columns — store ms.
    created_at: ts('2025-04-25T08:30:00') * 1000,
    updated_at: ts('2025-04-25T08:30:00') * 1000,
  },
  {
    id: 2,
    test_run_id: null,
    test_runs_case_id: null,
    test_case_id: 1,
    url: 'https://github.com/example/shop-web/issues/456',
    provider: 'github-issue',
    key: '#456',
    title: 'Fix credit card checkout timeout',
    status_text: 'open',
    status_color: 'neutral',
    metadata: null,
    unfurled_at: null,
    created_by: null,
    created_at: ts('2025-04-24T10:00:00') * 1000,
    updated_at: ts('2025-04-24T10:00:00') * 1000,
  },
  {
    id: 3,
    test_run_id: null,
    test_runs_case_id: 5,
    test_case_id: null,
    url: 'https://linear.app/team/issue/TEAM-789/paypal-issue',
    provider: 'linear',
    key: 'TEAM-789',
    title: 'PayPal sandbox timeout investigation',
    status_text: null,
    status_color: null,
    metadata: null,
    unfurled_at: null,
    created_by: null,
    created_at: ts('2025-04-25T09:00:00') * 1000,
    updated_at: ts('2025-04-25T09:00:00') * 1000,
  },
  {
    // The Jira issue the login 500 (cluster 3) is tracked in, filed from Piwi
    // through the demo's Jira connection (`app/demo/api/integrations.ts`) and
    // In Progress, as its triage note says. Its key stays under the DEMO-1xx
    // keys the demo files, and no connection row backs it: a dev server seeded
    // from the demo never polls a Jira it cannot reach.
    id: 4,
    failure_cluster_id: 3,
    url: 'https://demo.atlassian.net/browse/DEMO-42',
    provider: 'jira',
    key: 'DEMO-42',
    title: '[Piwi] Login returns 500 when verifyCredentials finds no user',
    status_text: 'In Progress',
    status_color: 'warning',
    metadata: { statusCategory: 'indeterminate', assignee: 'David Lee' },
    unfurled_at: null,
    connection_id: null,
    external_id: '10042',
    origin: 'created',
    created_by: 4,
    created_at: ts('2025-04-24T12:00:00') * 1000,
    updated_at: ts('2025-04-25T08:00:00') * 1000,
  },
];

// The links the link step writes when a run fails into a cluster, for the issues its tests name. The Apple Pay
// checkout's `piwi:issue` annotation (`demoTestMeta`) names DEMO-57 and DEMO-61, issues of the bound DEMO project the
// demo's Jira knows (`DEMO_JIRA_ISSUES`), linked read-only with the test as their source into cluster 2; DEMO-64 is not
// in Jira, so the cluster's links end with *and 1 more named by its tests*. DEMO-61 is Done, so the known issue is
// DEMO-57, the oldest one still open. The PayPal and credit card checkouts name DEMO-52 and DEMO-53 in tags the
// project's issue key pattern matches (`demoTags`) into cluster 1: DEMO-52 is a Bug, the binding's issue type, so it
// is linked with the tag as its source, and DEMO-53 is a Task, so cluster 1 neither links nor counts it, since keys the
// type filter drops stay out of the count. No connection row backs them, like DEMO-42.
{
  const demoIssue = (key) => DEMO_JIRA_ISSUES.find((issue) => issue.key === key);
  const seedDeclaredLink = ({ clusterId, key, origin, title, source, offset }) => {
    const issue = demoIssue(key);
    const cluster = FAILURE_CLUSTERS.find((c) => c.id === clusterId);
    const testCaseId = caseIdByKey.get(`1\x00tests/checkout/checkout.spec.ts\x00${title}`);
    // Linked when the test's latest run failed into the cluster finished.
    const linkedAt =
      (latestTrc(testCaseId, (t) => t.failure_cluster_id === clusterId)?.started_at ?? cluster.updated_at * 1000) +
      offset;
    ENTITY_LINKS.push({
      id: Math.max(...ENTITY_LINKS.map((l) => l.id)) + 1,
      failure_cluster_id: clusterId,
      url: `https://demo.atlassian.net/browse/${issue.key}`,
      provider: 'jira',
      key: issue.key,
      title: issue.title,
      status_text: issue.status,
      status_color: issue.statusColor,
      metadata: { statusCategory: issue.statusCategory, source: { testCaseId, ...source } },
      unfurled_at: linkedAt,
      connection_id: null,
      external_id: issue.id,
      origin,
      created_by: null,
      created_at: linkedAt,
      updated_at: linkedAt,
    });
  };
  ['DEMO-57', 'DEMO-61'].forEach((key, offset) =>
    seedDeclaredLink({
      clusterId: 2,
      key,
      origin: 'annotation',
      title: 'should complete checkout with Apple Pay',
      source: {},
      offset,
    }),
  );
  FAILURE_CLUSTERS.find((c) => c.id === 2).declared_issues_more = 1;
  seedDeclaredLink({
    clusterId: 1,
    key: 'DEMO-52',
    origin: 'tag',
    title: 'should complete checkout with PayPal',
    source: { tag: '@DEMO-52' },
    offset: 0,
  });
}

// ── Users, groups & role bindings ───────────────────────────────────────────
// Seed the canonical demo identities and groups so the access model is usable
// in the demo (the "act as" switcher in the banner picks one of these).
const USERS = [...DEMO_USERS]
  .sort((a, b) => a.id - b.id)
  .map((u) => ({
    id: u.id,
    username: u.username,
    password: '', // demo identities are switched client-side, never logged in
    role: u.instanceRole,
    name: u.name,
    email: u.email,
    email_verified: 1,
    created_at: ts('2025-01-20'),
    updated_at: ts('2025-01-20'),
  }));

const accessCreatedAt = new Date('2025-02-10').getTime(); // timestamp_ms columns
const GROUPS = DEMO_GROUPS.map((g) => ({
  id: g.id,
  name: g.name,
  description: g.description,
  created_by: null,
  created_at: accessCreatedAt,
  updated_at: accessCreatedAt,
}));
const GROUP_MEMBERS = DEMO_GROUPS.flatMap((g) =>
  g.memberIds.map((userId) => ({ group_id: g.id, user_id: userId, added_by: null, created_at: accessCreatedAt })),
);

// The default demo identity connected the desktop app, which Connected apps lists as online: the demo's router
// answers every target as online. Its key may also compare with the team instance, as the device flow gives a desktop
// app's key while the instance does not decline it. The key's hash matches no key anyone holds.
const CONNECTED_APP_KEYS = [
  {
    id: 1,
    user_id: DEFAULT_DEMO_USER.id,
    name: 'Piwi Desktop on DEMO-LAPTOP (macOS)',
    key_hash: 'demo-connected-app-'.padEnd(64, '0'),
    key_prefix: 'demo0000',
    client_kind: 'desktop',
    permissions: ['run:receive', 'project:read'],
    created_at: ts('2025-04-20T09:00:00'),
    last_used_at: ts('2025-04-25T08:00:00'),
  },
];
// Settings → Credentials: the Jenkins user the API project's CI actions name, one shared with every project, which
// no action names yet and whose secret is read from a server variable, the GitHub token of every example repository
// the instance's source control lists, the shop-web one the checkout project names, the Zephyr Scale token of the
// canned connection, and the Jenkins user the other projects' re-run jobs name. The demo stores no secret. Its log:
// dispatches, a refusal, the Check reads of one hour, repository reads, a commit status, a pull request comment, and
// the connection's reads and results upload.
const CREDENTIALS = [
  {
    id: 1,
    name: 'Jenkins · piwi-bot',
    description: 'The Jenkins user allowed to build the API jobs.',
    service: 'ci-server',
    user_name: 'piwi-bot',
    destination: 'https://jenkins.example.com/',
    secret: null,
    all_projects: 0,
    allowed_inputs: null,
    custom_requests: 0,
    disabled: 0,
    managed_by: 'db',
    created_by: DEFAULT_DEMO_USER.id,
    created_at: ts('2025-03-10T09:00:00') * 1000,
    rotated_at: ts('2025-04-01T09:00:00') * 1000,
    last_used_at: ts('2025-04-24T15:42:00') * 1000,
  },
  {
    id: 2,
    name: 'Jenkins · release-bot',
    description: 'Starts the release smoke jobs; sends only the target environment.',
    service: 'ci-server',
    user_name: 'release-bot',
    destination: 'https://jenkins.example.com/job/release/',
    secret: null,
    secret_env: 'PIWI_CREDENTIAL_RELEASE_BOT',
    all_projects: 1,
    allowed_inputs: ['TARGET_ENV'],
    custom_requests: 0,
    disabled: 0,
    managed_by: 'db',
    created_by: DEFAULT_DEMO_USER.id,
    created_at: ts('2025-04-18T11:00:00') * 1000,
    rotated_at: ts('2025-04-18T11:00:00') * 1000,
    last_used_at: null,
  },
  {
    id: 3,
    name: 'GitHub · example',
    description: 'Reads the example repositories; the instance’s source control.',
    service: 'scm',
    user_name: null,
    destination: 'https://api.github.com/repos/example/',
    secret: null,
    all_projects: 1,
    allowed_inputs: null,
    custom_requests: 0,
    disabled: 0,
    managed_by: 'db',
    created_by: DEFAULT_DEMO_USER.id,
    created_at: ts('2025-02-20T09:00:00') * 1000,
    rotated_at: ts('2025-04-02T09:00:00') * 1000,
    last_used_at: ts('2025-04-25T08:40:00') * 1000,
  },
  {
    id: 4,
    name: 'GitHub · shop-web',
    description: 'Writes pull-request feedback and commit statuses on shop-web.',
    service: 'scm',
    user_name: null,
    destination: 'https://api.github.com/repos/example/shop-web/',
    secret: null,
    all_projects: 0,
    allowed_inputs: null,
    custom_requests: 0,
    disabled: 0,
    managed_by: 'db',
    created_by: DEFAULT_DEMO_USER.id,
    created_at: ts('2025-03-05T10:00:00') * 1000,
    rotated_at: ts('2025-03-05T10:00:00') * 1000,
    last_used_at: ts('2025-04-25T09:05:00') * 1000,
  },
  {
    id: DEMO_TEST_MANAGEMENT_CREDENTIAL.id,
    name: DEMO_TEST_MANAGEMENT_CREDENTIAL.name,
    description: null,
    service: 'zephyr-scale',
    user_name: null,
    destination: `${DEMO_TEST_MANAGEMENT_CONNECTION.baseUrl}/`,
    secret: null,
    all_projects: 1,
    allowed_inputs: null,
    custom_requests: 0,
    disabled: 0,
    managed_by: 'db',
    created_by: DEFAULT_DEMO_USER.id,
    created_at: ts('2025-04-10T09:00:00') * 1000,
    rotated_at: ts('2025-04-10T09:00:00') * 1000,
    last_used_at: ts('2025-04-25T08:15:00') * 1000,
  },
  {
    id: QA_BOT_CREDENTIAL_ID,
    name: 'Jenkins · qa-bot',
    description: 'The Jenkins user allowed to build the web, mobile and component test jobs.',
    service: 'ci-server',
    user_name: 'qa-bot',
    destination: 'https://jenkins.example.com/',
    secret: null,
    all_projects: 0,
    allowed_inputs: null,
    custom_requests: 0,
    disabled: 0,
    managed_by: 'db',
    created_by: DEFAULT_DEMO_USER.id,
    created_at: ts('2025-04-24T09:30:00') * 1000,
    rotated_at: ts('2025-04-24T09:30:00') * 1000,
    last_used_at: null,
  },
  {
    id: PER_USER_CREDENTIAL_ID,
    name: 'Jenkins · in your name',
    description: 'Builds the API nightly job in the name of whoever starts it, with their own Jenkins API token.',
    service: 'ci-server',
    user_name: null,
    destination: 'https://jenkins.example.com/',
    secret: null,
    all_projects: 0,
    allowed_inputs: null,
    custom_requests: 0,
    disabled: 0,
    managed_by: 'db',
    per_user: 1,
    token_help_url: 'https://jenkins.example.com/me/security/',
    created_by: DEFAULT_DEMO_USER.id,
    created_at: ts('2025-04-22T09:00:00') * 1000,
    rotated_at: ts('2025-04-22T09:00:00') * 1000,
    last_used_at: ts('2025-04-24T18:10:00') * 1000,
  },
];
/** A per-user GitLab credential, through an OAuth application each person authorizes; no action names it yet. */
CREDENTIALS.push({
  id: 8,
  name: 'GitLab · in your name',
  description: 'Runs GitLab pipelines in the name of whoever starts them, once they authorized the Piwi application.',
  service: 'scm',
  user_name: null,
  destination: 'https://gitlab.com/',
  secret: null,
  all_projects: 0,
  allowed_inputs: null,
  custom_requests: 0,
  disabled: 0,
  managed_by: 'db',
  per_user: 1,
  token_help_url: null,
  oauth_client_id: 'piwi-demo-application',
  created_by: DEFAULT_DEMO_USER.id,
  created_at: ts('2025-04-23T09:00:00') * 1000,
  rotated_at: ts('2025-04-23T09:00:00') * 1000,
  last_used_at: null,
});
/** The people who gave their own Jenkins token for the per-user credential; the demo keeps no secret. */
const CREDENTIAL_USER_TOKENS = [
  { userId: DEFAULT_DEMO_USER.id, remoteUser: DEFAULT_DEMO_USER.username, state: 'ready', at: '2025-04-22T09:05:00' },
  { userId: 6, remoteUser: 'quinn', state: 'ready', at: '2025-04-23T10:20:00', usedAt: '2025-04-24T18:10:00' },
  { userId: 7, remoteUser: 'jordan', state: 'invalid', at: '2025-04-23T14:00:00', usedAt: '2025-04-24T18:30:00' },
].map((t, i) => ({
  id: i + 1,
  credential_id: PER_USER_CREDENTIAL_ID,
  user_id: t.userId,
  remote_user: t.remoteUser,
  secret: '',
  state: t.state,
  created_at: ts(t.at) * 1000,
  tested_at: ts(t.at) * 1000,
  last_used_at: t.usedAt ? ts(t.usedAt) * 1000 : null,
}));
const CREDENTIAL_PROJECTS = [
  { credential_id: 1, project_id: 2 },
  { credential_id: PER_USER_CREDENTIAL_ID, project_id: 2 },
  { credential_id: 8, project_id: 1 },
  { credential_id: 4, project_id: 1 },
  // qa-bot builds the jobs of every project whose CI actions `jenkinsRerun` writes.
  ...PROJECTS.filter((p) => p.ci_rerun?.actions.some((a) => a.target.credentialId === QA_BOT_CREDENTIAL_ID)).map(
    (p) => ({ credential_id: QA_BOT_CREDENTIAL_ID, project_id: p.id }),
  ),
];
/** The SCM credential each project names; the others read with the instance's. */
const PROJECT_SCM_CREDENTIALS = { 1: 4 };
for (const project of PROJECTS) project.scm_credential_id = PROJECT_SCM_CREDENTIALS[project.id] ?? null;
const credentialUse = (id, at, fields) => ({
  id,
  credential_id: 1,
  credential_name: 'Jenkins · piwi-bot',
  project_id: 2,
  user_id: DEFAULT_DEMO_USER.id,
  api_key_id: null,
  subject_type: 'ci-action',
  count: 1,
  created_at: ts(at) * 1000,
  last_at: ts(at) * 1000,
  ...fields,
});
// The audit log: how the demo's access came to be, a few sign-ins and a failed one. Who acted, from which address (the
// documentation ranges), about whom; `created_at` is a timestamp_ms column.
const userNamed = (username) => DEMO_USERS.find((u) => u.username === username);
let auditEventId = 1;
function auditEvent(at, action, actor, fields = {}) {
  const by = actor === null ? null : userNamed(actor);
  return {
    id: auditEventId++,
    action,
    actor_kind: fields.actor_kind ?? (by ? 'user' : 'anonymous'),
    actor_user_id: by?.id ?? null,
    actor_api_key_id: null,
    actor_name: by?.username ?? null,
    subject_type: fields.subject_type ?? null,
    subject_id: fields.subject_id ?? null,
    subject_name: fields.subject_name ?? null,
    project_id: fields.project_id ?? null,
    details: fields.details ?? null,
    ip: fields.ip ?? '203.0.113.10',
    created_at: ts(at) * 1000,
  };
}
const aboutUser = (username) => ({ subject_type: 'user', subject_id: userNamed(username).id, subject_name: username });
const aboutGroup = (id) => ({
  subject_type: 'group',
  subject_id: id,
  subject_name: DEMO_GROUPS.find((g) => g.id === id).name,
});
const AUDIT_EVENTS = [
  auditEvent('2025-01-20T09:00:00', 'auth.setup', null, aboutUser('demo-admin')),
  auditEvent('2025-01-20T09:01:00', 'auth.sign-in', 'demo-admin', {
    ...aboutUser('demo-admin'),
    details: { method: 'password' },
  }),
  ...['quinn-qa-lead', 'jordan-qa', 'priya-api', 'ci-uploader', 'sam-checkout'].map((username, i) =>
    auditEvent(`2025-01-20T09:0${i + 2}:00`, 'user.created', 'demo-admin', {
      ...aboutUser(username),
      details: { role: 'member' },
    }),
  ),
  ...DEMO_GROUPS.flatMap((g, i) => [
    auditEvent(`2025-02-10T10:${i}0:00`, 'group.created', 'demo-admin', aboutGroup(g.id)),
    auditEvent(`2025-02-10T10:${i}1:00`, 'group.members-changed', 'demo-admin', {
      ...aboutGroup(g.id),
      details: { added: g.memberIds.map((id) => DEMO_USERS.find((u) => u.id === id).username), removed: [] },
    }),
    ...g.bindings.map((b, j) =>
      auditEvent(`2025-02-10T10:${i}${j + 2}:00`, 'access.changed', 'demo-admin', {
        ...aboutGroup(g.id),
        project_id: b.projectId,
        details: {
          from: null,
          to: b.role,
          ...(b.projectId === null
            ? { allProjects: true }
            : { project: PROJECTS.find((p) => p.id === b.projectId).name }),
        },
      }),
    ),
  ]),
  auditEvent('2025-02-10T11:00:00', 'access.changed', 'demo-admin', {
    ...aboutUser('quinn-qa-lead'),
    project_id: 1,
    details: { from: null, to: 'project_admin', project: 'e2e-checkout' },
  }),
  auditEvent('2025-02-10T11:05:00', 'access.changed', 'demo-admin', {
    ...aboutUser('ci-uploader'),
    details: { from: null, to: 'uploader', allProjects: true },
  }),
  ...CONNECTED_APP_KEYS.map((key) =>
    auditEvent('2025-02-12T08:15:00', 'api-key.created', DEMO_USERS.find((u) => u.id === key.user_id).username, {
      ...aboutUser(DEMO_USERS.find((u) => u.id === key.user_id).username),
      ip: null,
      details: { keyId: key.id, key: key.name, prefix: key.key_prefix, client: key.client_kind },
    }),
  ),
  auditEvent('2025-03-05T14:20:00', 'access.changed', 'quinn-qa-lead', {
    ...aboutUser('sam-checkout'),
    project_id: 1,
    ip: '198.51.100.7',
    details: { from: null, to: 'contributor', project: 'e2e-checkout' },
  }),
  auditEvent('2025-04-02T08:45:00', 'mcp-client.authorized', 'priya-api', {
    ...aboutUser('priya-api'),
    ip: null,
    details: { client: 'Claude Code', scope: 'mcp' },
  }),
  auditEvent('2025-04-18T16:30:00', 'auth.password-changed', 'priya-api', {
    ...aboutUser('priya-api'),
    ip: '2001:db8:4:12::31',
  }),
  auditEvent('2025-04-22T10:12:00', 'access.changed', 'quinn-qa-lead', {
    ...aboutUser('sam-checkout'),
    project_id: 1,
    ip: '198.51.100.7',
    details: { from: 'contributor', to: 'viewer', project: 'e2e-checkout' },
  }),
  auditEvent('2025-01-20T09:07:00', 'user.created', 'demo-admin', {
    ...aboutUser('noah-newcomer'),
    details: { role: 'member' },
  }),
  auditEvent('2025-04-23T09:01:00', 'user.invited', 'demo-admin', aboutUser('noah-newcomer')),
  auditEvent('2025-04-24T07:58:00', 'auth.sign-in-failed', null, {
    ...aboutUser('sam-checkout'),
    ip: '198.51.100.23',
    details: { method: 'password', reason: 'wrong-password' },
  }),
  auditEvent('2025-04-24T07:59:00', 'auth.sign-in', 'sam-checkout', {
    ...aboutUser('sam-checkout'),
    ip: '198.51.100.23',
    details: { method: 'password' },
  }),
  auditEvent('2025-04-25T08:20:00', 'auth.sign-in', 'demo-admin', {
    ...aboutUser('demo-admin'),
    details: { method: 'password' },
  }),
  auditEvent('2025-04-25T08:22:00', 'credential.created', 'demo-admin', {
    subject_type: 'credential',
    subject_id: CREDENTIALS[0].id,
    subject_name: CREDENTIALS[0].name,
    details: { service: CREDENTIALS[0].service, host: new URL(CREDENTIALS[0].destination).host },
  }),
  auditEvent('2025-04-25T08:24:00', 'connection.created', 'demo-admin', {
    subject_type: 'connection',
    subject_id: DEMO_TEST_MANAGEMENT_CONNECTION_ID,
    subject_name: DEMO_TEST_MANAGEMENT_CONNECTION.name,
    details: {
      provider: DEMO_TEST_MANAGEMENT_CONNECTION.provider,
      host: new URL(DEMO_TEST_MANAGEMENT_CONNECTION.baseUrl).host,
    },
  }),
  auditEvent('2025-04-25T08:26:00', 'settings.changed', 'demo-admin', {
    subject_type: 'instance',
    details: { area: 'localization', changed: ['timeZone'] },
  }),
  auditEvent('2025-04-25T08:28:00', 'project.environment-updated', 'quinn-qa-lead', {
    subject_type: 'project',
    subject_id: 1,
    subject_name: 'E2E Checkout',
    project_id: 1,
    ip: '198.51.100.7',
    details: { project: 'E2E Checkout', environment: 'staging', changed: ['description'] },
  }),
  auditEvent('2025-04-25T08:30:00', 'project.updated', 'quinn-qa-lead', {
    subject_type: 'project',
    subject_id: 1,
    subject_name: 'E2E Checkout',
    project_id: 1,
    ip: '198.51.100.7',
    details: { project: 'E2E Checkout', changed: ['description'] },
  }),
];

const CREDENTIAL_USES = [
  credentialUse(1, '2025-04-22T10:05:00', {
    feature: 'ci-check',
    subject_id: 'smoke-staging',
    destination: 'https://jenkins.example.com/job/api/job/smoke/api/json',
    result: 'ok',
    reason: null,
    count: 3,
    last_at: ts('2025-04-22T10:31:00') * 1000,
  }),
  credentialUse(2, '2025-04-23T09:12:00', {
    feature: 'ci-dispatch',
    subject_id: 'rerun-failed-tests',
    destination: 'https://jenkins.example.com/job/api/job/integration/buildWithParameters',
    result: 'ok',
    reason: null,
  }),
  credentialUse(3, '2025-04-23T17:40:00', {
    feature: 'ci-dispatch',
    subject_id: 'smoke-staging',
    destination: 'https://jenkins.example.com/job/api/job/smoke/buildWithParameters',
    result: 'failed',
    reason: 'The CI server answered 503',
  }),
  credentialUse(4, '2025-04-24T08:02:00', {
    feature: 'ci-dispatch',
    project_id: 1,
    user_id: null,
    subject_id: 'rerun-checkout',
    destination: 'https://jenkins.example.com/job/checkout/buildWithParameters',
    result: 'refused',
    reason: 'The credential "Jenkins · piwi-bot" is not shared with this project.',
  }),
  credentialUse(5, '2025-04-24T15:42:00', {
    feature: 'ci-dispatch',
    subject_id: 'rerun-failed-tests',
    destination: 'https://jenkins.example.com/job/api/job/integration/buildWithParameters',
    result: 'ok',
    reason: null,
  }),
  credentialUse(6, '2025-04-25T08:02:00', {
    credential_id: 3,
    credential_name: 'GitHub · example',
    feature: 'scm-read',
    project_id: 3,
    user_id: null,
    subject_type: null,
    subject_id: null,
    destination: 'https://api.github.com/repos/example/design-system',
    result: 'ok',
    reason: null,
    count: 14,
    last_at: ts('2025-04-25T08:40:00') * 1000,
  }),
  credentialUse(7, '2025-04-25T09:00:00', {
    credential_id: 4,
    credential_name: 'GitHub · shop-web',
    feature: 'scm-read',
    project_id: 1,
    user_id: null,
    subject_type: null,
    subject_id: null,
    destination: 'https://api.github.com/repos/example/shop-web',
    result: 'ok',
    reason: null,
    count: 22,
    last_at: ts('2025-04-25T09:05:00') * 1000,
  }),
  credentialUse(8, '2025-04-25T09:04:00', {
    credential_id: 4,
    credential_name: 'GitHub · shop-web',
    feature: 'scm-status',
    project_id: 1,
    user_id: null,
    subject_type: 'commit',
    subject_id: SCM_REPOS[1].commits[0].sha,
    destination: 'https://api.github.com/repos/example/shop-web',
    result: 'ok',
    reason: null,
  }),
  credentialUse(9, '2025-04-25T09:05:00', {
    credential_id: 4,
    credential_name: 'GitHub · shop-web',
    feature: 'scm-comment',
    project_id: 1,
    user_id: null,
    subject_type: 'pull-request',
    subject_id: '42',
    destination: 'https://api.github.com/repos/example/shop-web',
    result: 'ok',
    reason: null,
  }),
  credentialUse(10, '2025-04-25T08:00:00', {
    credential_id: DEMO_TEST_MANAGEMENT_CREDENTIAL.id,
    credential_name: DEMO_TEST_MANAGEMENT_CREDENTIAL.name,
    feature: 'integration-read',
    project_id: null,
    user_id: null,
    subject_type: null,
    subject_id: null,
    destination: `${DEMO_TEST_MANAGEMENT_CONNECTION.baseUrl}/`,
    result: 'ok',
    reason: null,
    count: 6,
    last_at: ts('2025-04-25T08:15:00') * 1000,
  }),
  credentialUse(11, '2025-04-25T08:15:00', {
    credential_id: DEMO_TEST_MANAGEMENT_CREDENTIAL.id,
    credential_name: DEMO_TEST_MANAGEMENT_CREDENTIAL.name,
    feature: 'integration-write',
    project_id: null,
    user_id: null,
    subject_type: null,
    subject_id: null,
    destination: `${DEMO_TEST_MANAGEMENT_CONNECTION.baseUrl}/`,
    result: 'ok',
    reason: null,
  }),
  // The per-user credential: Quinn's own build, then Jordan's, which Jenkins refused (401): his token is marked refused.
  credentialUse(12, '2025-04-24T18:10:00', {
    credential_id: PER_USER_CREDENTIAL_ID,
    credential_name: 'Jenkins · in your name',
    user_id: 6,
    remote_user: 'quinn',
    feature: 'ci-dispatch',
    subject_id: 'nightly-in-your-name',
    destination: 'https://jenkins.example.com/job/api/job/nightly/buildWithParameters',
    result: 'ok',
    reason: null,
  }),
  credentialUse(13, '2025-04-24T18:30:00', {
    credential_id: PER_USER_CREDENTIAL_ID,
    credential_name: 'Jenkins · in your name',
    user_id: 7,
    remote_user: 'jordan',
    feature: 'ci-dispatch',
    subject_id: 'nightly-in-your-name',
    destination: 'https://jenkins.example.com/job/api/job/nightly/buildWithParameters',
    result: 'failed',
    reason: 'The CI server answered 401',
  }),
];
const RUN_TARGETS = [
  {
    id: 1,
    user_id: DEFAULT_DEMO_USER.id,
    api_key_id: 1,
    kind: 'desktop',
    device_name: 'Piwi Desktop on DEMO-LAPTOP (macOS)',
    platform: 'macos',
    version: DEMO_PIWI_VERSION,
    project_ids: [1],
    last_seen_at: ts('2025-04-25T08:00:00') * 1000,
    created_at: ts('2025-04-20T09:00:00') * 1000,
  },
];

// The default demo identity starred two projects, Web Dashboard first, the day after the newer of them was created,
// so they lead its sidebar and Home's Project health in that order.
const PROJECT_STARS = [5, 2].map((projectId, i, starred) => ({
  id: i + 1,
  user_id: DEFAULT_DEMO_USER.id,
  project_id: projectId,
  created_at: (Math.max(...starred.map(projectCreatedAt)) + 86_400) * 1000 + i,
}));

// Notification channels and what they are subscribed to: the checkout team's Slack channel takes E2E Checkout's
// failures on its default branch and its new clusters as they happen, the QA team's mailbox gets a morning digest of
// every project's new and regressed clusters and incidents, and follows Web Dashboard's flakiness as it happens. Id 1
// is the demo's account email (`app/demo/api/demo-channel.ts`), which the demo stores when it first lists the channels.
const QA_TEAM_CHANNEL_ID = 3;
const channelsCreatedAt = (projectCreatedAt(1) + 2 * 86_400) * 1000;
const NOTIFICATION_CHANNELS = [
  {
    id: 2,
    name: '#checkout-alerts',
    type: 'slack',
    config: { webhookUrl: 'https://hooks.slack.com/services/T00000000/B00000000/demo-checkout-alerts' },
    user_id: null,
    verified: 1,
    created_at: channelsCreatedAt,
    updated_at: channelsCreatedAt,
  },
  {
    id: QA_TEAM_CHANNEL_ID,
    name: 'QA team',
    type: 'email',
    config: { address: 'qa-team@example.com' },
    user_id: null,
    verified: 1,
    created_at: channelsCreatedAt + 600_000,
    updated_at: channelsCreatedAt + 600_000,
  },
];
// The administrator created both channels for everyone, as `POST /api/channels` records it (`channelAuditEvent`).
AUDIT_EVENTS.push(
  ...NOTIFICATION_CHANNELS.map((channel) =>
    auditEvent(new Date(channel.created_at).toISOString(), 'channel.created', 'demo-admin', {
      subject_type: 'channel',
      subject_id: channel.id,
      subject_name: channel.name,
      details: { type: channel.type, everyone: true },
    }),
  ),
  // The administrator turned auto-heal and pull-request feedback on, as their settings routes record it
  // (`settingsChangedEvent`).
  ...[
    ['auto-heal', DEFAULT_AUTO_HEAL, AUTO_HEAL_KEY],
    ['pr-feedback', DEFAULT_PR_FEEDBACK, PR_FEEDBACK_KEY],
  ].map(([area, before, key]) => {
    const after = APP_SETTINGS.find((row) => row.key === key);
    return auditEvent(new Date(after.updated_at * 1000).toISOString(), 'settings.changed', 'demo-admin', {
      subject_type: 'instance',
      details: {
        area,
        changed: Object.keys(before).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after.value[k])),
      },
    });
  }),
);
// The log's ids follow its times, as an autoincrement key gives them.
AUDIT_EVENTS.sort((a, b) => a.created_at - b.created_at).forEach((row, i) => {
  row.id = i + 1;
});
const SUBSCRIPTIONS = [
  {
    channel_id: 2,
    project_id: 1,
    events: ['run.failed.default_branch', 'cluster.new', 'environment.incident'],
    filters: null,
    mode: 'realtime',
    digest_at: null,
  },
  {
    channel_id: QA_TEAM_CHANNEL_ID,
    project_id: null,
    events: ['cluster.new', 'cluster.regressed', 'environment.incident'],
    filters: null,
    mode: 'digest',
    digest_at: '08:00',
  },
  {
    channel_id: QA_TEAM_CHANNEL_ID,
    project_id: WEB_DASHBOARD_PROJECT_ID,
    events: ['run.failed', 'flakiness.spike', 'cluster.fixed'],
    filters: { defaultBranchOnly: true },
    mode: 'realtime',
    digest_at: null,
  },
].map((sub, i) => {
  // Hours after both its channel and its project.
  const from = Math.max(channelsCreatedAt, sub.project_id ? projectCreatedAt(sub.project_id) * 1000 : 0);
  const at = from + (i + 1) * 3_600_000;
  return { id: i + 1, user_id: null, ...sub, muted_until: null, active: 1, created_at: at, updated_at: at };
});

const ROLE_BINDINGS = [];
let roleBindingId = 1;
function bindRole(subject, binding) {
  ROLE_BINDINGS.push({
    id: roleBindingId++,
    user_id: subject.userId ?? null,
    group_id: subject.groupId ?? null,
    project_id: binding.projectId,
    role: binding.role,
    created_by: null,
    created_at: accessCreatedAt,
  });
}
for (const g of DEMO_GROUPS) for (const b of g.bindings) bindRole({ groupId: g.id }, b);
for (const u of DEMO_USERS) {
  // Administrators open every project without a binding.
  if (u.instanceRole === 'administrator') continue;
  for (const b of u.bindings) bindRole({ userId: u.id }, b);
}

// ── Locator healing snapshots ───────────────────────────────────────────────
// One row per (test_case_id, location) — the same schema as the live server.
// Locations are the real call sites in the fixture sources: the failing
// locators' rows sit exactly where the error's innermost stack frame points
// (`extractErrorLocation` takes the first frame), so the healing ladder's
// exact-location rung hits. `last_seen_*` comes from the actual generated run
// history: a failing locator was last captured on the case's most recent
// PASSING execution; locators that still succeed update on every execution.
function locatorSig(method, strings) {
  return createHash('sha256')
    .update(`${method} ${JSON.stringify(strings)}`, 'utf-8')
    .digest('hex');
}

/** `file:line:col` of the step of a test's model that acts on `locator`: where a snapshot of that locator is taken. */
function modelStepSite(projectId, title, locator) {
  const step = testModelSteps(projectId, title, '').find((s) => s.subtitle === locator);
  if (!step) throw new Error(`No step of ${title} acts on ${locator}`);
  return step.location;
}

/** last_seen fields from a case's most recent execution matching `filter`. */
function lastSeen(projectId, specFile, title, filter) {
  const caseId = caseIdByKey.get(`${projectId}\x00${specFile}\x00${title}`);
  const trc = latestTrc(caseId, filter);
  return trc
    ? { last_seen_run_id: trc.test_run_id, last_seen_at: trc.started_at }
    : { last_seen_run_id: null, last_seen_at: BASE_START_MS };
}
const seenOnPass = (pid, file, title) => lastSeen(pid, file, title, (t) => t.status === 'passed');
const seenOnRun = (pid, file, title) => lastSeen(pid, file, title, (t) => t.status !== 'didnotrun');

// Shared alternative lists — each sorted descending by stability score.
const ALT_CHECKOUT_PAY = [
  { locator: "getByTestId('checkout-pay')", method: 'getByTestId', args: { testId: 'checkout-pay' }, score: 100 },
  {
    locator: "getByRole('button', { name: 'Pay now' })",
    method: 'getByRole',
    args: { role: 'button', name: 'Pay now' },
    score: 90,
  },
  { locator: "getByText('Pay now')", method: 'getByText', args: { text: 'Pay now' }, score: 75 },
  { locator: "locator('#checkout-pay')", method: 'locator', args: { selector: '#checkout-pay' }, score: 65 },
];

// Alternatives for the email field as the contact-method selector renders it: an input named by its aria-label, in the
// `email-field` wrapper.
const ALT_CHECKOUT_CONTACT_EMAIL = [
  {
    locator: "getByRole('textbox', { name: 'Contact email' })",
    method: 'getByRole',
    args: { role: 'textbox', name: 'Contact email' },
    score: 90,
  },
  { locator: "getByLabel('Contact email')", method: 'getByLabel', args: { label: 'Contact email' }, score: 85 },
  {
    locator: "getByTestId('email-field').getByRole('textbox')",
    method: 'getByRole',
    args: { role: 'textbox', anchorTestId: 'email-field' },
    score: 72,
  },
  { locator: "locator('#checkout-email')", method: 'locator', args: { selector: '#checkout-email' }, score: 65 },
];

/**
 * The email fill of the card and PayPal tests, as the reporter captures it in the newest runs: the locator's regex
 * name reaches the server as `{}`, so its fingerprint holds the role alone; the field is the contact-method selector's
 * input.
 */
const contactEmailCapture = (testCaseId, title) => ({
  id: lsId++,
  test_case_id: testCaseId,
  location: modelStepSite(1, title, "getByRole('textbox', { name: /email/i })"),
  used_method: 'getByRole',
  used_args: ['textbox', { name: {} }],
  used_args_fp: locatorSig('getByRole', ['textbox']),
  element_tag: 'input',
  element_attrs: {
    type: 'email',
    id: 'checkout-email',
    'aria-label': 'Contact email',
    accessibleName: 'Contact email',
    center: { x: 640, y: 540 },
    rolePosition: { role: 'textbox', count: 4, index: 0 },
    ancestors: [
      {
        tag: 'fieldset',
        depth: 1,
        testId: 'email-field',
        role: 'group',
        ariaLabel: null,
        scopedRoleCount: 1,
        testIdCount: 1,
      },
      {
        tag: 'form',
        depth: 2,
        testId: 'checkout-form',
        id: 'checkout',
        role: null,
        ariaLabel: 'Checkout',
        scopedRoleCount: 4,
        testIdCount: 1,
        idCount: 1,
        roleCount: 1,
      },
    ],
  },
  element_text: '',
  alternatives: ALT_CHECKOUT_CONTACT_EMAIL,
  ...seenOnRun(1, 'tests/checkout/checkout.spec.ts', title),
});

// Alternatives for the email field that later fails on a label rename (cluster
// #2's showcase), as captured before the rename. The field has NO data-testid of
// its own, so capture generates an ancestor-scoped alternative (72) from the
// per-field `email-field` wrapper. When the label changes, the two name-based
// alternatives (90/85) go stale, and healing finds the field by its place among
// the form's textboxes under its new name.
const ALT_CHECKOUT_EMAIL_RENAMED = [
  {
    locator: "getByRole('textbox', { name: 'Email address' })",
    method: 'getByRole',
    args: { role: 'textbox', name: 'Email address' },
    score: 90,
  },
  { locator: "getByLabel('Email address')", method: 'getByLabel', args: { label: 'Email address' }, score: 85 },
  {
    locator: "getByTestId('email-field').getByRole('textbox')",
    method: 'getByRole',
    args: { role: 'textbox', anchorTestId: 'email-field' },
    score: 72,
  },
  { locator: "locator('#checkout-email')", method: 'locator', args: { selector: '#checkout-email' }, score: 65 },
];

const ALT_CARD_NUMBER = [
  { locator: "getByTestId('card-number')", method: 'getByTestId', args: { testId: 'card-number' }, score: 100 },
  { locator: "getByLabel('Card number')", method: 'getByLabel', args: { label: 'Card number' }, score: 85 },
  {
    locator: "getByPlaceholder('1234 5678 9012 3456')",
    method: 'getByPlaceholder',
    args: { placeholder: '1234 5678 9012 3456' },
    score: 80,
  },
  { locator: "locator('#card-number')", method: 'locator', args: { selector: '#card-number' }, score: 65 },
];

const ALT_CARD_EXPIRY = [
  { locator: "getByTestId('card-expiry')", method: 'getByTestId', args: { testId: 'card-expiry' }, score: 100 },
  { locator: "getByLabel('Expiry date')", method: 'getByLabel', args: { label: 'Expiry date' }, score: 85 },
  { locator: "getByPlaceholder('MM / YY')", method: 'getByPlaceholder', args: { placeholder: 'MM / YY' }, score: 80 },
];

const ALT_PAYPAL_BTN = [
  { locator: "getByTestId('paypal-btn')", method: 'getByTestId', args: { testId: 'paypal-btn' }, score: 100 },
  {
    locator: "getByRole('button', { name: 'Continue with PayPal' })",
    method: 'getByRole',
    args: { role: 'button', name: 'Continue with PayPal' },
    score: 90,
  },
  {
    locator: "getByText('Continue with PayPal')",
    method: 'getByText',
    args: { text: 'Continue with PayPal' },
    score: 75,
  },
  { locator: "locator('.paypal-button')", method: 'locator', args: { selector: '.paypal-button' }, score: 30 },
];

const ALT_CART_REMOVE = [
  { locator: "getByTestId('remove-item-btn')", method: 'getByTestId', args: { testId: 'remove-item-btn' }, score: 100 },
  {
    locator: "getByRole('button', { name: 'Remove' })",
    method: 'getByRole',
    args: { role: 'button', name: 'Remove' },
    score: 90,
  },
  { locator: "getByText('Remove')", method: 'getByText', args: { text: 'Remove' }, score: 75 },
  { locator: "locator('.cart-item-remove')", method: 'locator', args: { selector: '.cart-item-remove' }, score: 30 },
];

const ALT_FULL_NAME = [
  { locator: "getByTestId('fullname-input')", method: 'getByTestId', args: { testId: 'fullname-input' }, score: 100 },
  { locator: "getByLabel('Full name')", method: 'getByLabel', args: { label: 'Full name' }, score: 85 },
  {
    locator: "getByPlaceholder('John Smith')",
    method: 'getByPlaceholder',
    args: { placeholder: 'John Smith' },
    score: 80,
  },
  { locator: "locator('#full-name')", method: 'locator', args: { selector: '#full-name' }, score: 65 },
];

const ALT_SAVE_ADDRESS = [
  {
    locator: "getByTestId('save-address-btn')",
    method: 'getByTestId',
    args: { testId: 'save-address-btn' },
    score: 100,
  },
  {
    locator: "getByRole('button', { name: 'Save address' })",
    method: 'getByRole',
    args: { role: 'button', name: 'Save address' },
    score: 90,
  },
  { locator: "getByText('Save address')", method: 'getByText', args: { text: 'Save address' }, score: 75 },
];

// Button strict-mode: the test called getByRole('button') without a name filter,
// resolving to 3 elements (Primary / Disabled / Loading…). Alternatives narrow
// the selector to the primary variant — the same one the diagnosis patch and
// the ARIA snapshot name.
const ALT_BUTTON_STRICT = [
  { locator: "getByTestId('primary-btn')", method: 'getByTestId', args: { testId: 'primary-btn' }, score: 100 },
  {
    locator: "getByRole('button', { name: 'Primary' })",
    method: 'getByRole',
    args: { role: 'button', name: 'Primary' },
    score: 90,
  },
  { locator: "getByText('Primary')", method: 'getByText', args: { text: 'Primary' }, score: 75 },
  { locator: "locator('.btn-primary')", method: 'locator', args: { selector: '.btn-primary' }, score: 30 },
];

const PAY_CLICK_SITE = storyByClusterId(1).captureLocation;
const EMAIL_FILL_SITE = storyByClusterId(2).captureLocation;
const BUTTON_CLICK_SITE = storyByClusterId(6).captureLocation;
const EXPORT_ASSERT_SITE = storyByClusterId(9).captureLocation;

const ALT_EXPORT_CSV = [
  {
    locator: "getByRole('button', { name: 'Export CSV' })",
    method: 'getByRole',
    args: { role: 'button', name: 'Export CSV' },
    score: 90,
  },
  { locator: "getByText('Export CSV')", method: 'getByText', args: { text: 'Export CSV' }, score: 75 },
  { locator: "locator('.export-btn')", method: 'locator', args: { selector: '.export-btn' }, score: 40 },
];

let lsId = 1;
const LOCATOR_SNAPSHOTS = [
  // ── Cluster #1: checkout Pay button (test_case_ids 1 & 2) ─────────────────
  // The click lives in the shared payment helper, so both checkout cases carry
  // a snapshot keyed at the SAME helper call site — exactly where the error's
  // innermost frame points, so the exact-location rung matches immediately.
  ...[
    ['should complete checkout with credit card', 1],
    ['should complete checkout with PayPal', 2],
  ].map(([title, testCaseId]) => ({
    id: lsId++,
    test_case_id: testCaseId,
    location: PAY_CLICK_SITE,
    used_method: 'getByRole',
    used_args: ['button', { name: 'Pay' }],
    used_args_fp: locatorSig('getByRole', ['button', 'Pay']),
    element_tag: 'button',
    element_attrs: {
      id: 'checkout-pay',
      'data-testid': 'checkout-pay',
      accessibleName: 'Pay now',
      center: { x: 640, y: 820 },
    },
    element_text: 'Pay now',
    alternatives: ALT_CHECKOUT_PAY,
    ...seenOnPass(1, 'tests/checkout/checkout.spec.ts', title),
  })),

  // ── Cluster #2: renamed email label (test_case_id 3) ──────────────────────
  // The last passing run captured the email field at its call site; the field
  // has an id and sits inside a per-field `email-field` wrapper (so an
  // ancestor-scoped locator is unique) but no data-testid of its own. When the
  // label later changes to "Contact email", healing matches the field by its
  // place among the form's four textboxes and recommends its new name.
  {
    id: lsId++,
    test_case_id: 3,
    location: EMAIL_FILL_SITE,
    used_method: 'getByLabel',
    used_args: ['Email address'],
    used_args_fp: locatorSig('getByLabel', ['Email address']),
    element_tag: 'input',
    element_attrs: {
      type: 'email',
      id: 'checkout-email',
      accessibleName: 'Email address',
      center: { x: 640, y: 300 },
      // The first of the form's four textboxes: the contact-method selector
      // keeps them four, so the renamed field is found at the same place.
      rolePosition: { role: 'textbox', count: 4, index: 0 },
      ancestors: [
        {
          tag: 'fieldset',
          depth: 1,
          testId: 'email-field',
          role: 'group',
          ariaLabel: null,
          scopedRoleCount: 1,
          testIdCount: 1,
        },
        {
          tag: 'form',
          depth: 2,
          testId: 'checkout-form',
          role: null,
          ariaLabel: 'Checkout',
          scopedRoleCount: 4,
          testIdCount: 1,
        },
      ],
    },
    element_text: '',
    alternatives: ALT_CHECKOUT_EMAIL_RENAMED,
    ...seenOnPass(1, 'tests/checkout/checkout.spec.ts', 'should complete checkout with Apple Pay'),
  },

  // ── Additional captures from the credit-card checkout flow (test_case_id 1) ─
  // Shows that the reporter captures every locator action in a run, not just
  // the one that later fails — these populate the test-case detail page. The
  // email fill sits in the spec; the card fields live in the shared helper.
  contactEmailCapture(1, 'should complete checkout with credit card'),
  {
    id: lsId++,
    test_case_id: 1,
    location: modelStepSite(1, 'should complete checkout with credit card', "getByLabel('Card number')"),
    used_method: 'getByLabel',
    used_args: ['Card number'],
    used_args_fp: locatorSig('getByLabel', ['Card number']),
    element_tag: 'input',
    element_attrs: {
      type: 'text',
      id: 'card-number',
      'data-testid': 'card-number',
      placeholder: '1234 5678 9012 3456',
      autocomplete: 'cc-number',
      center: { x: 640, y: 620 },
    },
    element_text: '',
    alternatives: ALT_CARD_NUMBER,
    ...seenOnRun(1, 'tests/checkout/checkout.spec.ts', 'should complete checkout with credit card'),
  },
  {
    id: lsId++,
    test_case_id: 1,
    location: modelStepSite(1, 'should complete checkout with credit card', "getByLabel('Expiry date')"),
    used_method: 'getByLabel',
    used_args: ['Expiry date'],
    used_args_fp: locatorSig('getByLabel', ['Expiry date']),
    element_tag: 'input',
    element_attrs: {
      type: 'text',
      id: 'card-expiry',
      'data-testid': 'card-expiry',
      placeholder: 'MM / YY',
      autocomplete: 'cc-exp',
      center: { x: 480, y: 660 },
    },
    element_text: '',
    alternatives: ALT_CARD_EXPIRY,
    ...seenOnRun(1, 'tests/checkout/checkout.spec.ts', 'should complete checkout with credit card'),
  },

  // ── Additional captures from the PayPal checkout flow (test_case_id 2) ─────
  contactEmailCapture(2, 'should complete checkout with PayPal'),
  {
    id: lsId++,
    test_case_id: 2,
    location: modelStepSite(
      1,
      'should complete checkout with PayPal',
      "getByRole('button', { name: 'Continue with PayPal' })",
    ),
    used_method: 'getByRole',
    used_args: ['button', { name: 'Continue with PayPal' }],
    used_args_fp: locatorSig('getByRole', ['button', 'Continue with PayPal']),
    element_tag: 'button',
    element_attrs: {
      'data-testid': 'paypal-btn',
      class: 'paypal-button btn',
      accessibleName: 'Continue with PayPal',
      center: { x: 640, y: 740 },
    },
    element_text: 'Continue with PayPal',
    alternatives: ALT_PAYPAL_BTN,
    ...seenOnRun(1, 'tests/checkout/checkout.spec.ts', 'should complete checkout with PayPal'),
  },

  // ── Cart add-to-cart (test_case_id 6 — should add item to cart) ──────────
  {
    id: lsId++,
    test_case_id: 6,
    location: modelStepSite(1, 'should add item to cart', "getByRole('button', { name: 'Add to cart' })"),
    used_method: 'getByRole',
    used_args: ['button', { name: 'Add to cart' }],
    used_args_fp: locatorSig('getByRole', ['button', 'Add to cart']),
    element_tag: 'button',
    element_attrs: {
      id: 'add-to-cart-btn',
      'data-testid': 'add-to-cart-btn',
      class: 'btn btn-primary add-to-cart',
      accessibleName: 'Add to cart',
      center: { x: 580, y: 390 },
    },
    element_text: 'Add to cart',
    alternatives: [
      {
        locator: "getByTestId('add-to-cart-btn')",
        method: 'getByTestId',
        args: { testId: 'add-to-cart-btn' },
        score: 100,
      },
      {
        locator: "getByRole('button', { name: 'Add to cart' })",
        method: 'getByRole',
        args: { role: 'button', name: 'Add to cart' },
        score: 90,
      },
      { locator: "getByText('Add to cart')", method: 'getByText', args: { text: 'Add to cart' }, score: 75 },
      { locator: "locator('#add-to-cart-btn')", method: 'locator', args: { selector: '#add-to-cart-btn' }, score: 65 },
    ],
    ...seenOnRun(1, 'tests/checkout/cart.spec.ts', 'should add item to cart'),
  },

  // ── Cart remove (test_case_id 7 — should remove item from cart) ──────────
  {
    id: lsId++,
    test_case_id: 7,
    location: modelStepSite(1, 'should remove item from cart', "getByRole('button', { name: 'Remove' })"),
    used_method: 'getByRole',
    used_args: ['button', { name: 'Remove' }],
    used_args_fp: locatorSig('getByRole', ['button', 'Remove']),
    element_tag: 'button',
    element_attrs: {
      'data-testid': 'remove-item-btn',
      class: 'btn-icon cart-item-remove',
      'aria-label': 'Remove item',
      accessibleName: 'Remove',
      center: { x: 980, y: 320 },
    },
    element_text: 'Remove',
    alternatives: ALT_CART_REMOVE,
    ...seenOnRun(1, 'tests/checkout/cart.spec.ts', 'should remove item from cart'),
  },

  // ── Shipping address form (test_case_id 11 — should fill and save shipping address) ─
  {
    id: lsId++,
    test_case_id: 11,
    location: modelStepSite(1, 'should fill and save shipping address', "getByLabel('Full name')"),
    used_method: 'getByLabel',
    used_args: ['Full name'],
    used_args_fp: locatorSig('getByLabel', ['Full name']),
    element_tag: 'input',
    element_attrs: {
      type: 'text',
      id: 'full-name',
      'data-testid': 'fullname-input',
      placeholder: 'John Smith',
      autocomplete: 'name',
      center: { x: 640, y: 280 },
    },
    element_text: '',
    alternatives: ALT_FULL_NAME,
    ...seenOnRun(1, 'tests/checkout/address.spec.ts', 'should fill and save shipping address'),
  },
  {
    id: lsId++,
    test_case_id: 11,
    location: modelStepSite(1, 'should fill and save shipping address', "getByLabel('Street address')"),
    used_method: 'getByLabel',
    used_args: ['Street address'],
    used_args_fp: locatorSig('getByLabel', ['Street address']),
    element_tag: 'input',
    element_attrs: {
      type: 'text',
      id: 'street-address',
      'data-testid': 'street-address',
      placeholder: '123 Main St',
      autocomplete: 'street-address',
      center: { x: 640, y: 340 },
    },
    element_text: '',
    alternatives: [
      {
        locator: "getByTestId('street-address')",
        method: 'getByTestId',
        args: { testId: 'street-address' },
        score: 100,
      },
      { locator: "getByLabel('Street address')", method: 'getByLabel', args: { label: 'Street address' }, score: 85 },
      {
        locator: "getByPlaceholder('123 Main St')",
        method: 'getByPlaceholder',
        args: { placeholder: '123 Main St' },
        score: 80,
      },
      { locator: "locator('#street-address')", method: 'locator', args: { selector: '#street-address' }, score: 65 },
    ],
    ...seenOnRun(1, 'tests/checkout/address.spec.ts', 'should fill and save shipping address'),
  },
  {
    id: lsId++,
    test_case_id: 11,
    location: modelStepSite(
      1,
      'should fill and save shipping address',
      "getByRole('button', { name: 'Save address' })",
    ),
    used_method: 'getByRole',
    used_args: ['button', { name: 'Save address' }],
    used_args_fp: locatorSig('getByRole', ['button', 'Save address']),
    element_tag: 'button',
    element_attrs: {
      'data-testid': 'save-address-btn',
      class: 'btn btn-primary',
      accessibleName: 'Save address',
      center: { x: 640, y: 540 },
    },
    element_text: 'Save address',
    alternatives: ALT_SAVE_ADDRESS,
    ...seenOnRun(1, 'tests/checkout/address.spec.ts', 'should fill and save shipping address'),
  },

  // ── Cluster #6: button strict-mode violation (test_case_id 27) ────────────
  // The snapshot is keyed at the getByRole call site. The error's frame carries
  // a column (as real captures do), so the ladder resolves via the
  // file:line rung (path-suffix tolerant) and then the locator signature.
  // The captured element is the PRIMARY variant — the same one the ARIA
  // snapshot, the diagnosis patch and the alternatives all name.
  {
    id: lsId++,
    test_case_id: 27,
    location: BUTTON_CLICK_SITE,
    used_method: 'getByRole',
    used_args: ['button'],
    used_args_fp: locatorSig('getByRole', ['button']),
    element_tag: 'button',
    element_attrs: {
      'data-testid': 'primary-btn',
      class: 'btn btn-primary',
      accessibleName: 'Primary',
      center: { x: 320, y: 280 },
    },
    element_text: 'Primary',
    alternatives: ALT_BUTTON_STRICT,
    ...seenOnPass(3, 'tests/ui/button.spec.ts', 'Button primary variant renders correctly'),
  },

  // ── Cluster #9: Export CSV button hidden in dark mode ─────────────────────
  // The locator is never acted on — it only appears in expect(…).toBeVisible()
  // — so this snapshot comes from the reporter's ASSERTION capture, keyed at
  // the expect() call site. On the failing (dark-mode) page the hidden button
  // is absent from the ARIA snapshot, so healing flags the name-derived
  // alternatives as stale, recommends the surviving class selector, and
  // advises adding a data-testid.
  {
    id: lsId++,
    test_case_id: caseIdByKey.get(`5\x00tests/admin/reports.spec.ts\x00exports the monthly report as CSV`),
    location: EXPORT_ASSERT_SITE,
    used_method: 'getByRole',
    used_args: ['button', { name: 'Export CSV' }],
    used_args_fp: locatorSig('getByRole', ['button', 'Export CSV']),
    element_tag: 'button',
    element_attrs: {
      class: 'export-btn',
      accessibleName: 'Export CSV',
      center: { x: 1180, y: 96 },
      // Three buttons at capture time (Toggle theme, Refresh data, Export
      // CSV); only two remain visible on the failing dark-mode page, so the
      // positional rename-rescue is correctly disqualified (count mismatch).
      rolePosition: { role: 'button', count: 3, index: 2 },
    },
    element_text: 'Export CSV',
    alternatives: ALT_EXPORT_CSV,
    ...seenOnPass(5, 'tests/admin/reports.spec.ts', 'exports the monthly report as CSV'),
  },
];

// ── Load-time timestamp rebase ─────────────────────────────────────────────
// Every timestamp above is anchored to a fixed generation-time window, so a
// committed seed would show runs that drift ever further into the past. To keep
// the demo feeling live, the seed shifts every timestamp forward when it runs —
// the first time a visitor opens the demo AND every time they reset the data —
// so the newest run always lands near "now". SQLite evaluates
// `strftime('%s','now')` at seed-run time, so the offset is computed relative to
// the actual moment of the visit, not to when the seed file was built.
//
// `ANCHOR_SEC` is the newest timestamp in the dataset (in seconds). Mapping it
// to the current time and shifting everything else by the same delta keeps the
// data's internal spacing intact and guarantees nothing lands in the future.
// ── Code reach (the source files each test executed) ─────────────────────────
/** Which app files each test reached, as the ingest derives it from the test's coverage (the checkout pass fills it). */
const CODE_REACH = [];

/** Line or function ranges as the coverage columns store them: `1-4,7`. */
const ranges = (list) =>
  (list ?? []).map(([start, end]) => (start === end ? String(start) : `${start}-${end}`)).join(',');
/** Each project's coverage fragments by their canonical content, so a file seen twice is stored once. */
const fragmentIds = new Map();
/** The id of a test's coverage of one file, as the ingest stores it: seen again, its last-seen time moves on. */
const fragmentId = (projectId, entry, seenAt) => {
  const file =
    typeof entry === 'string'
      ? { runtime: 'browser', path: entry, blob: null, functions: '', lines: '' }
      : { ...entry, functions: ranges(entry.functions), lines: ranges(entry.lines) };
  const canonical = JSON.stringify([file.runtime, file.path, file.blob ?? '', file.functions, file.lines]);
  const key = `${projectId}\x00${canonical}`;
  if (!fragmentIds.has(key)) {
    const id = COVERAGE_FRAGMENTS.length + 1;
    COVERAGE_FRAGMENTS.push({
      id,
      project_id: projectId,
      hash: createHash('sha256').update(canonical).digest('hex'),
      runtime: file.runtime,
      path: file.path,
      blob: file.blob,
      functions: file.functions || null,
      lines: file.lines || null,
      created_at: seenAt,
      last_seen_at: seenAt,
    });
    fragmentIds.set(key, id);
  }
  const id = fragmentIds.get(key);
  const fragment = COVERAGE_FRAGMENTS[id - 1];
  fragment.last_seen_at = Math.max(fragment.last_seen_at, seenAt);
  return id;
};
/** The payload of fragment ids an execution's coverage names, stored once per project and content. */
const coveragePayloadId = (projectId, ids, createdAt) => {
  const content = JSON.stringify([...ids].sort((a, b) => a - b));
  const key = `${projectId}\x00coverage\x00${content}`;
  if (!casePayloadIds.has(key)) {
    const id = CASE_PAYLOADS.length + 1;
    CASE_PAYLOADS.push({
      id,
      project_id: projectId,
      hash: createHash('sha256').update(content).digest('hex'),
      content,
      size: content.length,
      created_at: createdAt,
    });
    casePayloadIds.set(key, id);
  }
  return casePayloadIds.get(key);
};

// ── Coverage (the suspect lines of a story's cluster) ─────────────────────────
// A story with `coverage` gets it on every execution of the newest run its
// cluster fails in, as the reporter's ingest stores it: one fragment per file
// (`canonicalCoverageFile`'s fields, hashed), a payload of fragment ids per
// execution, and per test case and runtime the fragments of that run
// (`test_coverage`, on the run's branch, '' for the default one). A browser
// file of a story names its path only, and only a Chromium execution records it; a server
// file names its git blob, the functions that ran and the executed lines. A
// story with `runCoverage` also gets the run's own coverage (`run_coverage`),
// with each server file's executable lines. Joined with the demo's canned
// changes, the cluster and its executions get suspect lines.
/** The checkout app's files each page of its tests loads, as the browser's coverage names them. */
const CHECKOUT_PAGE_FILES = {
  '/checkout': [
    'src/components/CheckoutForm.vue',
    'src/components/ContactFields.vue',
    'src/components/PayButton.vue',
    'src/lib/payment-provider.ts',
    'src/lib/cart.ts',
  ],
  '/checkout/address': ['src/components/AddressForm.vue'],
  '/cart': ['src/pages/cart.vue', 'src/lib/cart.ts'],
  '/products/espresso-grinder': ['src/pages/products/[slug].vue', 'src/lib/cart.ts'],
  '/orders/1042': ['src/pages/orders/[id].vue'],
};

/** The lines the browser runs of a checkout app file whose source the demo does not hold. */
const CHECKOUT_FILE_LINES = 40;

/**
 * The checkout app's files `pages` load, at `commitSha`: each with the git blob id of its version there, which
 * changes with every commit that changes the file, and the lines the browser ran: the whole module, which it runs on
 * load. A file a commit adds is in none before it. A pull request's
 * commit holds its branch's changes over the default branch as it stood then.
 */
function checkoutFilesAt(pages, commitSha) {
  const repo = SCM_REPOS[1];
  const paths = [...new Set(pages.flatMap((page) => CHECKOUT_PAGE_FILES[page] ?? []))];
  const pullRequest = (repo.pullRequests ?? []).find((pr) => pr.commits.some((c) => c.sha === commitSha));
  const branchCommits = pullRequest
    ? pullRequest.commits.slice(pullRequest.commits.findIndex((c) => c.sha === commitSha))
    : [];
  const at = Date.parse((branchCommits[0] ?? repo.commits.find((c) => c.sha === commitSha))?.date ?? '');
  const history = [...branchCommits, ...repo.commits.filter((c) => Date.parse(c.date) <= at)];
  return paths.flatMap((path) => {
    const change = history.find((c) => c.files.some((f) => f.filename === path));
    if (change?.files.find((f) => f.filename === path).status === 'removed') return [];
    const added = repo.commits.find((c) => c.files.some((f) => f.filename === path && f.status === 'added'));
    if (added && !history.includes(added)) return [];
    const version = change?.sha ?? 'base';
    const blob = createHash('sha1').update(`blob ${path}\0${version}`).digest('hex');
    // A version's length: the latest version's, less what each later commit of the default branch added to it.
    const at = change ? repo.commits.indexOf(change) : repo.commits.length;
    const later = at >= 0 ? repo.commits.slice(0, at) : [];
    const length = later.reduce(
      (n, c) => n - c.files.filter((f) => f.filename === path).reduce((d, f) => d + f.additions - f.deletions, 0),
      SOURCE_FILES[path]?.length ?? CHECKOUT_FILE_LINES,
    );
    return [{ path, blob, lines: [[1, length]] }];
  });
}

const COVERAGE_FRAGMENTS = [];
const TEST_COVERAGE = [];
const RUN_COVERAGE = [];
/** `coverage_executable`: per project, runtime, path and blob, the executable lines of that file version. */
const COVERAGE_VERSIONS = new Map();
/** `coverage_reports` and `coverage_report_files`: the unit-test coverage uploaded for a story's covered commit. */
const COVERAGE_REPORTS = [];
const COVERAGE_REPORT_FILES = [];
/** `coverage_daily`: the combined coverage of the days before the covered commit, for the coverage trend. */
const COVERAGE_DAILY = [];

/** The covered project's named areas: its front end and its API. */
const COVERAGE_AREAS = [
  { name: 'front', include: ['src/'] },
  { name: 'back', include: ['api/'] },
];

/**
 * Thirty days of combined coverage before a story's covered run, climbing
 * toward the commit's own totals, which the demo computes when it opens:
 * every suite together, each suite, and each of the project's areas.
 */
function seedCoverageDaily(story, run) {
  const project = PROJECTS.find((p) => p.id === story.projectId);
  if (project) project.coverage_areas = JSON.stringify(COVERAGE_AREAS);
  const runDay = Math.floor(run.start_time / 86400) * 86400;
  const lines = [
    // [suite, area, executable lines, share run 30 days back, share run the day before]
    ['combined', '', 116, 0.48, 0.6],
    ['unit-back', '', 116, 0.2, 0.23],
    ['unit-front', '', 116, 0.2, 0.26],
    ['e2e', '', 116, 0.25, 0.31],
    ['combined', 'front', 63, 0.3, 0.37],
    ['combined', 'back', 53, 0.7, 0.79],
  ];
  for (let back = 30; back >= 1; back--) {
    for (const [suite, area, lineCount, from, to] of lines) {
      const executable = lineCount - Math.round((back * lineCount) / 600);
      const share = from + ((to - from) * (30 - back)) / 29;
      pushCoverageDaily(story, run, runDay - back * 86400, suite, area, executable, Math.round(executable * share));
    }
  }
}

/** One `coverage_daily` row of the covered project. */
function pushCoverageDaily(story, run, daySec, suite, area, executable, executed) {
  COVERAGE_DAILY.push({
    id: COVERAGE_DAILY.length + 1,
    project_id: story.projectId,
    day: new Date(daySec * 1000).toISOString().slice(0, 10),
    branch: '',
    suite,
    area,
    commit_sha: run.commit_sha,
    executable_lines: executable,
    executed_lines: executed,
    undetermined_lines: 0,
    known_functions: 0,
    run_functions: 0,
    files: 0,
    unit_only_lines: 0,
    e2e_only_lines: 0,
    both_lines: 0,
    commit_seen_at: daySec,
    computed_at: daySec,
  });
}

/** Two pushes of the covered project's `develop` branch, before its covered commit, with unit-test reports only. */
const DEVELOP_COMMITS = ['e1d2c3b4a5968778695a4b3c2d1e0f9a8b7c6d5e', 'f2e3d4c5b6a7988796a5b4c3d2e1f0a9b8c7d6e5'];

/**
 * The unit tests of the commit a story's run coverage was recorded at, as
 * `piwi coverage upload` would send them: the back end's tests (coverlet)
 * ran the first statements of each API file and counted its braces too; the
 * front end's (Vitest) ran part of each browser file, whose version the
 * commit's inventory names. Two more tracked files no suite names are the
 * files without coverage data.
 *
 * Two pushes of `develop` came before it: the first uploaded both suites, the
 * second the front end's only. When the demo computes the totals, the second
 * push's report supersedes the first's front-end report and carries its
 * back-end one forward, so the first push keeps only its totals.
 */
function seedCoverageReports(story, run, fragmentIdOf) {
  const project = PROJECTS.find((p) => p.id === story.projectId);
  const branch = run.branch && run.branch !== project?.default_branch ? run.branch : '';
  const blobOf = (path) => createHash('sha1').update(`demo-blob:${path}`).digest('hex');
  const expand = (list) => list.flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a + i));
  const toRanges = (lines) => {
    const out = [];
    for (const line of [...new Set(lines)].sort((a, b) => a - b)) {
      const last = out[out.length - 1];
      if (last && last[1] === line - 1) last[1] = line;
      else out.push([line, line]);
    }
    return out;
  };
  const back = story.runCoverage
    .filter((entry) => entry.runtime === 'server' && entry.blob && entry.executable?.length)
    .map((entry) => {
      const statements = expand(entry.executable);
      // coverlet also counts the line after each statement block: a closing brace.
      const executable = toRanges([...statements, ...entry.executable.map(([, end]) => end + 1)]);
      return {
        path: entry.path,
        blob: entry.blob,
        executable,
        lines: toRanges(statements.slice(0, Math.ceil(statements.length / 2))),
        functions: (entry.functions ?? []).slice(0, 1),
        allFunctions: entry.functions ?? [],
      };
    });
  const browserPaths = [
    ...new Set(
      Object.values(story.coverage)
        .flat()
        .filter((e) => typeof e === 'string'),
    ),
  ].sort();
  const front = browserPaths.map((path, i) => ({
    path,
    blob: blobOf(path),
    executable: [
      [3, 14],
      [18, 26],
    ],
    lines:
      i % 2 === 0
        ? [[3, 10]]
        : [
            [3, 14],
            [18, 20],
          ],
    functions: [[2, 15]],
    allFunctions: [
      [2, 15],
      [17, 27],
    ],
  }));
  const extra = ['api/Billing/InvoiceEndpoints.cs', 'src/pages/billing/index.vue'];
  const inventory = [
    ...back.map((f) => [f.path, f.blob]),
    ...front.map((f) => [f.path, f.blob]),
    ...extra.map((path) => [path, blobOf(path)]),
  ].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const content = JSON.stringify(inventory);
  const inventoryId = CASE_PAYLOADS.length + 1;
  CASE_PAYLOADS.push({
    id: inventoryId,
    project_id: story.projectId,
    hash: createHash('sha256').update(content).digest('hex'),
    content,
    size: content.length,
    created_at: run.start_time,
  });
  const pushReport = (commit, reportBranch, suite, tool, files, at) => {
    const id = COVERAGE_REPORTS.length + 1;
    COVERAGE_REPORTS.push({
      id,
      project_id: story.projectId,
      commit_sha: commit,
      branch: reportBranch,
      suite,
      kind: 'unit',
      tool,
      incomplete: 0,
      file_count: files.length,
      inventory_payload_id: inventoryId,
      inventory_count: inventory.length,
      created_at: at,
      updated_at: at,
    });
    for (const file of files) {
      COVERAGE_REPORT_FILES.push({
        id: COVERAGE_REPORT_FILES.length + 1,
        report_id: id,
        path: file.path,
        fragment_id: fragmentIdOf(story.projectId, file, at),
      });
    }
  };
  // The second push of develop ran more of the front end.
  const frontLater = front.map((file) => ({
    ...file,
    lines: [
      [3, 14],
      [18, 22],
    ],
  }));
  pushReport(run.commit_sha, branch, 'unit-back', 'cobertura', back, run.start_time);
  pushReport(run.commit_sha, branch, 'unit-front', 'lcov', front, run.start_time);
  pushReport(DEVELOP_COMMITS[0], 'develop', 'unit-back', 'cobertura', back, run.start_time - 2 * 86400);
  pushReport(DEVELOP_COMMITS[0], 'develop', 'unit-front', 'lcov', front, run.start_time - 2 * 86400);
  pushReport(DEVELOP_COMMITS[1], 'develop', 'unit-front', 'lcov', frontLater, run.start_time - 86400);
}
{
  /** A coverage report's file as a fragment, under the runtime `report`, hashed as `canonicalCoverageFile` hashes it. */
  const fragmentIdOfReportFile = (projectId, file, seenAt) => {
    const columns = {
      functions: ranges(file.functions),
      lines: ranges(file.lines),
      executable: ranges(file.executable),
      allFunctions: ranges(file.allFunctions),
    };
    const canonical = JSON.stringify([
      'report',
      file.path,
      file.blob,
      columns.functions,
      columns.lines,
      columns.executable,
      columns.allFunctions,
    ]);
    const key = `${projectId}\x00${canonical}`;
    if (!fragmentIds.has(key)) {
      const id = COVERAGE_FRAGMENTS.length + 1;
      COVERAGE_FRAGMENTS.push({
        id,
        project_id: projectId,
        hash: createHash('sha256').update(canonical).digest('hex'),
        runtime: 'report',
        path: file.path,
        blob: file.blob,
        functions: columns.functions || null,
        lines: columns.lines || null,
        executable: columns.executable || null,
        all_functions: columns.allFunctions || null,
        created_at: seenAt,
        last_seen_at: seenAt,
      });
      fragmentIds.set(key, id);
    }
    return fragmentIds.get(key);
  };
  for (const story of FAILURE_STORIES) {
    if (!story.coverage) continue;
    const run = coverageRunOf(story);
    if (!run) continue;
    const project = PROJECTS.find((p) => p.id === story.projectId);
    const branch = run.branch && run.branch !== project?.default_branch ? run.branch : '';
    const covered = new Set();
    for (const trc of TEST_RUNS_CASES) {
      if (trc.test_run_id !== run.id || (trc.status !== 'failed' && trc.status !== 'passed')) continue;
      const { file, title } = caseById.get(trc.test_case_id);
      const files = storyCoverageFiles(story, file, title).filter(
        (entry) => typeof entry !== 'string' || trc.browser.browserName === 'chromium',
      );
      if (!files.length) continue;
      const ids = files.map((entry) => fragmentId(story.projectId, entry, run.start_time));
      trc.coverage_payload_id = coveragePayloadId(story.projectId, ids, run.start_time);
      for (const id of ids) {
        const key = `${trc.test_case_id}\x00${id}`;
        if (covered.has(key)) continue;
        covered.add(key);
        TEST_COVERAGE.push({
          id: TEST_COVERAGE.length + 1,
          project_id: story.projectId,
          test_case_id: trc.test_case_id,
          branch,
          runtime: COVERAGE_FRAGMENTS[id - 1].runtime,
          fragment_id: id,
          last_seen_run_id: run.id,
          last_seen_at: run.start_time * 1000,
        });
      }
    }
    for (const entry of story.runCoverage ?? []) {
      RUN_COVERAGE.push({
        id: RUN_COVERAGE.length + 1,
        run_id: run.id,
        project_id: story.projectId,
        runtime: entry.runtime,
        path: entry.path,
        blob: entry.blob,
        functions: ranges(entry.functions) || null,
        lines: ranges(entry.lines) || null,
        executable: null,
      });
      // What the file's version holds is stored once per version, as `storeFileVersions` does.
      const executable = ranges(entry.executable);
      const key = `${story.projectId}\x00${entry.runtime}\x00${entry.path}\x00${entry.blob}`;
      if (executable && entry.blob && !COVERAGE_VERSIONS.has(key)) {
        COVERAGE_VERSIONS.set(key, {
          id: COVERAGE_VERSIONS.size + 1,
          project_id: story.projectId,
          runtime: entry.runtime,
          path: entry.path,
          blob: entry.blob,
          lines: executable,
          functions: null,
          created_at: run.start_time,
        });
      }
    }
    if (story.runCoverage?.length) {
      // Its backend restarted halfway through: the run's server coverage is incomplete, and the
      // commit's e2e suite with it (the run is its only one).
      run.server_coverage_gaps = JSON.stringify([
        {
          origin: 'http://localhost:5080',
          reason: 'restarted',
          at: new Date((run.start_time + Math.round((run.duration ?? 0) / 2000)) * 1000).toISOString(),
        },
      ]);
      seedCoverageReports(story, run, fragmentIdOfReportFile);
      seedCoverageDaily(story, run);
    }
  }

  // The order-dependent flake: every execution of the toggle and of the
  // organization test records its coverage. A toggle execution that started
  // before the organization test finished saved the theme into a conflict,
  // which only its failed first attempts did; each test's latest run gives
  // its test coverage, from its last execution there.
  {
    const { projectId, coverage } = ORDER_FLAKE;
    const project = PROJECTS.find((p) => p.id === projectId);
    const latest = new Map();
    const runs = TEST_RUNS.filter((r) => r.project_id === projectId).sort((a, b) => a.id - b.id);
    for (const run of runs) {
      const rows = TEST_RUNS_CASES.filter(
        (trc) =>
          trc.test_run_id === run.id &&
          trc.started_at !== null &&
          (trc.test_case_id === ORDER_DEMO.caseId || trc.test_case_id === ORDER_DEMO.earlierCaseId),
      ).sort((a, b) => a.started_at - b.started_at);
      const others = rows.filter((o) => o.test_case_id === ORDER_DEMO.earlierCaseId);
      for (const trc of rows) {
        let entries = coverage.earlier;
        if (trc.test_case_id === ORDER_DEMO.caseId) {
          // No organization test of the run had finished when the toggle started.
          const conflicted = others.length > 0 && others.every((o) => o.started_at + o.duration > trc.started_at);
          if (conflicted !== (trc.status === 'failed')) {
            throw new Error(
              `Execution ${trc.id}: the toggle fails exactly when the organization test has not finished`,
            );
          }
          entries = conflicted ? coverage.conflicted : coverage.saved;
        }
        const ids = entries.map((entry) => fragmentId(projectId, entry, run.start_time));
        trc.coverage_payload_id = coveragePayloadId(projectId, ids, run.start_time);
        if (!latest.has(trc.test_case_id) || latest.get(trc.test_case_id).run === run) {
          latest.set(trc.test_case_id, { run, ids });
        }
      }
    }
    for (const [testCaseId, { run, ids }] of latest) {
      for (const id of ids) {
        TEST_COVERAGE.push({
          id: TEST_COVERAGE.length + 1,
          project_id: projectId,
          test_case_id: testCaseId,
          branch: run.branch && run.branch !== project?.default_branch ? run.branch : '',
          runtime: COVERAGE_FRAGMENTS[id - 1].runtime,
          fragment_id: id,
          last_seen_run_id: run.id,
          last_seen_at: run.start_time * 1000,
        });
      }
    }
  }
}

// ── A test paused at editor breakpoints (post-processing, rng-free) ─────────
// A run the editor started on a branch, one checkout test in a headed browser
// with two breakpoints (`PIWI_PAUSE_AT`): it stood 4.2 s at the click on Add to
// cart and 6.4 s at the cart total's assertion, which then ran out its 5 s and
// failed. As the reporter stores it: every timestamp is the clock's, each stop
// is a `pause` step event, the step of each held call holds its stop, and the
// test's duration, Playwright's, leaves the stops out. The page polls its quote
// during the second stop. Dated before the project's newest runs and on a
// branch, so the project's pages, which read its default branch, leave it out,
// and a run from the editor sends no notification. Its failure is a cluster of its
// own, seen in this editor run alone: Home's inbox leaves it out until someone
// shows the failures seen only in developers' local runs.
{
  const testCase = TEST_CASES.find((c) => c.project_id === 1 && c.title === 'should display cart total correctly');
  const template = TEST_RUNS_CASES.filter((row) => row.test_case_id === testCase.id && row.status === 'passed')
    .filter((row) => row.started_at !== null)
    .sort((a, b) => b.started_at - a.started_at)[0];
  if (!template) throw new Error('No passing cart total execution to model the paused one on');
  const caseDef = caseById.get(testCase.id);
  const commit = SCM_REPOS[1].commits[0];
  // A developer's run, against their local server.
  const base = new URL(projectOrigin(1, 'development'));
  const url = (path) => new URL(path, base).href;
  const file = caseDef.file;
  // The call sites of its steps, from its test model.
  const callSites = testModelSteps(1, caseDef.title, base.origin).map((step) => step.location);
  const [, failingColumn] = /:(\d+)$/.exec(callSites[3]);

  const T = BASE_START_MS - 90 * 60 * 1000;
  const stops = [
    { at: 1_080, duration: 4_200, title: "Click getByRole('button', { name: 'Add to cart' })", line: 2 },
    { at: 5_820, duration: 6_400, title: 'Expect "toHaveText" getByTestId(\'cart-total\')', line: 4 },
  ];
  const expectTimeoutMs = 5_000;
  const error = buildWebAssertionError({
    matcher: 'expect(locator).toHaveText(expected)',
    locator: "getByTestId('cart-total')",
    expected: '"$59.98"',
    received: '"$54.98"',
    timeoutMs: expectTimeoutMs,
    callLog: [
      `Expect "toHaveText" with timeout ${expectTimeoutMs}ms`,
      "waiting for getByTestId('cart-total')",
      `  9 × locator resolved to <output data-testid="cart-total">$54.98</output>`,
      '    - unexpected value "$54.98"',
    ],
    frames: [{ file, line: caseDef.declLine + 4, column: Number(failingColumn) }],
  });
  const steps = [
    {
      title: 'Navigate',
      subtitle: '/cart',
      category: 'navigation',
      at: 400,
      duration: 620,
      params: { url: url('/cart') },
      location: callSites[0],
    },
    {
      title: 'Click',
      subtitle: "getByRole('button', { name: 'Add to cart' })",
      category: 'action',
      at: 1_060,
      duration: 4_200 + 260,
      params: { locator: "getByRole('button', { name: 'Add to cart' })" },
      location: callSites[1],
    },
    {
      title: 'Fill "2"',
      subtitle: "getByLabel('Quantity')",
      category: 'input',
      at: 5_560,
      duration: 210,
      params: { locator: "getByLabel('Quantity')", value: '2' },
      location: callSites[2],
    },
    {
      title: 'Expect "toHaveText"',
      subtitle: "getByTestId('cart-total')",
      category: 'assertion',
      at: 5_800,
      duration: 6_400 + expectTimeoutMs + 20,
      params: { locator: "getByTestId('cart-total')", expected: '$59.98' },
      location: callSites[3],
      failed: true,
      error: { message: error.split('\n')[0] },
    },
  ];
  const lastStep = steps[steps.length - 1];
  const afterHooksAt = lastStep.at + lastStep.duration + 20;
  const clockMs = afterHooksAt + 220;
  const pausedMs = stops.reduce((sum, stop) => sum + stop.duration, 0);
  const duration = clockMs - pausedMs;
  const ownMs = (step) =>
    step.duration -
    stops.reduce(
      (sum, stop) =>
        sum + Math.max(0, Math.min(step.at + step.duration, stop.at + stop.duration) - Math.max(step.at, stop.at)),
      0,
    );
  const slowest = steps.reduce((a, b) => (ownMs(b) > ownMs(a) ? b : a));

  // The run before it, from the same editor window, whose runs the developer shares live together: its test stood at
  // the first breakpoint until they started it again, which cancelled it, so it stored no result. The paused run
  // continues it (`continued_in_id`), and its page says so.
  const earlierId = runId++;
  const id = runId++;
  const executionId = trcId++;
  const startTime = Math.floor(T / 1000);
  const earlierStart = startTime - 4 * 60;
  TEST_RUNS.push({
    id: earlierId,
    project_id: 1,
    status: 'cancelled',
    start_time: earlierStart,
    duration: 9_000,
    total_tests: 1,
    passed_tests: 0,
    failed_tests: 0,
    skipped_tests: 0,
    did_not_run_tests: 0,
    flaky_tests: 0,
    avg_test_duration: null,
    p90_test_duration: null,
    environment: 'development',
    branch: 'fix/cart-total',
    label: null,
    metadata: {
      piwiOrigin: { kind: 'editor' },
      scm: { commit: commit.sha, branch: 'fix/cart-total', author: commit.author, commitMessage: commit.message },
    },
    origin: 'editor',
    reporter_id: DEMO_DEVELOPER.id,
    commit_sha: commit.sha,
    stream_token: null,
    instance_id: null,
    playwright_version: DEMO_PLAYWRIGHT_VERSION,
    reporter_version: DEMO_PIWI_VERSION,
    is_full_run: 0,
    filter_details: JSON.stringify({ files: [`${file}:${caseDef.declLine}`] }),
    kept_at: null,
    kept_by: null,
    keep_source: null,
    keep_reason: null,
    continued_in_id: id,
    created_at: earlierStart,
    updated_at: earlierStart + 9,
  });
  TEST_RUNS.push({
    id,
    project_id: 1,
    status: 'failed',
    start_time: startTime,
    duration: clockMs + 1_400,
    total_tests: 1,
    passed_tests: 0,
    failed_tests: 1,
    skipped_tests: 0,
    did_not_run_tests: 0,
    flaky_tests: 0,
    avg_test_duration: duration,
    p90_test_duration: duration,
    environment: 'development',
    branch: 'fix/cart-total',
    label: null,
    metadata: {
      piwiOrigin: { kind: 'editor' },
      scm: { commit: commit.sha, branch: 'fix/cart-total', author: commit.author, commitMessage: commit.message },
    },
    // `runOrigin(metadata)`: the run the editor started.
    origin: 'editor',
    reporter_id: DEMO_DEVELOPER.id,
    commit_sha: commit.sha,
    stream_token: null,
    instance_id: null,
    playwright_version: DEMO_PLAYWRIGHT_VERSION,
    reporter_version: DEMO_PIWI_VERSION,
    is_full_run: 0,
    filter_details: JSON.stringify({ files: [`${file}:${caseDef.declLine}`] }),
    kept_at: null,
    kept_by: null,
    keep_source: null,
    keep_reason: null,
    created_at: startTime,
    updated_at: startTime + Math.ceil((clockMs + 1_400) / 1000),
  });
  const fp = await computeDemoFingerprint(error);
  if (FAILURE_CLUSTERS.some((c) => c.project_id === 1 && c.fingerprint === fp.fingerprint)) {
    throw new Error('The paused editor run’s failure fingerprints like a story cluster');
  }
  const clusterId = Math.max(...FAILURE_CLUSTERS.map((c) => c.id)) + 1;
  FAILURE_CLUSTERS.push({
    id: clusterId,
    project_id: 1,
    fingerprint: fp.fingerprint,
    signature: fp.signature,
    error_type: fp.errorType,
    selector: fp.selector,
    sample_error: error,
    status: 'open',
    triage_note: null,
    first_seen_run_id: id,
    last_seen_run_id: id,
    // A run from an editor joins its failures to their clusters without counting them as occurrences.
    occurrences: 0,
    created_at: startTime,
    updated_at: startTime,
  });
  TEST_RUNS_CASES.push({
    ...template,
    id: executionId,
    test_run_id: id,
    status: 'failed',
    duration,
    error,
    failure_cluster_id: clusterId,
    retries: 0,
    repeat_each_index: 0,
    attempts: JSON.stringify([{ retry: 0, status: 'failed', duration, startedAt: T }]),
    is_new_regression: 0,
    is_new_flaky: 0,
    line: caseDef.declLine,
    column: caseDef.declColumn,
    steps: steps.map(({ at, ...step }) => ({ ...step, startTime: T + at })),
    locator_pages_payload_id: null,
    step_events: [
      {
        title: 'Before Hooks',
        category: 'hook',
        startedAt: T,
        duration: 380,
        status: 'passed',
        location: null,
        hooks: [
          { title: 'Fixture "context"', category: 'fixture', duration: 130 },
          { title: 'Fixture "page"', category: 'fixture', duration: 110 },
          { title: 'beforeEach hook', category: 'hook', duration: 140 },
        ],
      },
      ...stops.map((stop) => ({
        title: stop.title,
        category: 'pause',
        startedAt: T + stop.at,
        duration: stop.duration,
        status: 'breakpoint',
        location: `${file}:${caseDef.declLine + stop.line}:5`,
      })),
      {
        title: 'After Hooks',
        category: 'hook',
        startedAt: T + afterHooksAt,
        duration: 220,
        status: 'passed',
        location: null,
        hooks: [
          { title: 'afterEach hook', category: 'hook', duration: 140 },
          { title: 'Fixture "page"', category: 'fixture', duration: 80 },
        ],
      },
    ],
    wasted_time_ms: 0,
    slowest_step: slowest.title,
    slowest_step_duration: ownMs(slowest),
    web_vitals: null,
    page_state: {
      url: url('/cart'),
      hash: null,
      historyState: null,
      localStorage: [{ key: 'cart', length: 214 }],
      sessionStorage: [],
      cookies: [],
    },
    ai_usage: null,
    console_logs: null,
    dialogs: null,
    aria_snapshot:
      '- main:\n  - heading "Your cart" [level=1]\n  - listitem: Linen tote\n  - spinbutton "Quantity": "2"\n' +
      '  - status: $54.98\n  - button "Checkout"',
    aria_snapshot_json: null,
    aria_snapshot_payload_id: null,
    test_source: null,
    test_source_frames: null,
    test_source_payload_id: null,
    test_source_frames_payload_id: null,
    evidence_sources: null,
    code_reach_payload_id: null,
    coverage_payload_id: null,
    page_inventory_payload_id: null,
    resources: null,
    worker_index: 0,
    shard_index: null,
    started_at: T,
    did_not_run_reason: null,
    blocked_by: null,
    created_at: T,
  });
  const requests = [
    { method: 'GET', path: '/cart', status: 200, at: 430, duration: 170, type: 'document', content: 'text/html' },
    { method: 'GET', path: '/api/cart', status: 200, at: 690, duration: 120 },
    { method: 'POST', path: '/api/cart/items', status: 201, at: 5_340, duration: 140 },
    { method: 'PATCH', path: '/api/cart/items/1042', status: 200, at: 5_640, duration: 230 },
    // The page polls its quote while the test stands at the assertion's breakpoint.
    { method: 'GET', path: '/api/cart/quote', status: 200, at: 6_900, duration: 1_800 },
    { method: 'GET', path: '/api/cart/quote', status: 200, at: 12_400, duration: 160 },
  ];
  for (const req of requests) {
    NETWORK_REQUESTS.push({
      id: nrId++,
      test_runs_case_id: executionId,
      test_run_id: id,
      method: req.method,
      url: url(req.path),
      normalized_url: seedNormalizeUrl(url(req.path)),
      status: req.status,
      duration: req.duration,
      start_time: T + req.at,
      resource_type: req.type ?? 'fetch',
      content_type: req.content ?? 'application/json',
      server_logs: null,
      server_traces: null,
      failure: null,
    });
  }
}

// ── A test ended at a stop (post-processing, rng-free) ──────────────────────
// A run the editor started on the same branch, one cart test stopped at its
// breakpoint (`PIWI_PAUSE_AT`) before it removes the item, and ended there with
// End the test: Playwright skips it with Piwi's reason, so the run passed and
// the result is marked "Ended at a stop", never a plain pass. Dated before the
// project's newest runs and on a branch, as the paused run above.
{
  const testCase = TEST_CASES.find((c) => c.project_id === 1 && c.title === 'should remove item from cart');
  const template = TEST_RUNS_CASES.filter((row) => row.test_case_id === testCase.id && row.status === 'passed')
    .filter((row) => row.started_at !== null)
    .sort((a, b) => b.started_at - a.started_at)[0];
  if (!template) throw new Error('No passing remove-from-cart execution to model the ended one on');
  const caseDef = caseById.get(testCase.id);
  const commit = SCM_REPOS[1].commits[0];
  const line = (n) => `${caseDef.file}:${caseDef.declLine + n}`;

  const T = BASE_START_MS - 75 * 60 * 1000;
  const stop = { at: 1_100, duration: 3_800, title: "Click getByRole('button', { name: 'Remove' })", line: 2 };
  const afterHooksAt = stop.at + stop.duration + 30;
  const clockMs = afterHooksAt + 200;
  // Playwright's duration leaves the stop out.
  const duration = clockMs - stop.duration;
  const id = runId++;
  const startTime = Math.floor(T / 1000);
  TEST_RUNS.push({
    id,
    project_id: 1,
    status: 'passed',
    start_time: startTime,
    duration: clockMs + 1_200,
    total_tests: 1,
    passed_tests: 0,
    failed_tests: 0,
    skipped_tests: 1,
    did_not_run_tests: 0,
    flaky_tests: 0,
    avg_test_duration: duration,
    p90_test_duration: duration,
    environment: 'development',
    branch: 'fix/cart-total',
    label: null,
    metadata: {
      piwiOrigin: { kind: 'editor' },
      scm: { commit: commit.sha, branch: 'fix/cart-total', author: commit.author, commitMessage: commit.message },
    },
    origin: 'editor',
    reporter_id: DEMO_DEVELOPER.id,
    commit_sha: commit.sha,
    stream_token: null,
    instance_id: null,
    playwright_version: DEMO_PLAYWRIGHT_VERSION,
    reporter_version: DEMO_PIWI_VERSION,
    is_full_run: 0,
    filter_details: JSON.stringify({ files: [`${caseDef.file}:${caseDef.declLine}`] }),
    kept_at: null,
    kept_by: null,
    keep_source: null,
    keep_reason: null,
    created_at: startTime,
    updated_at: startTime + Math.ceil((clockMs + 1_200) / 1000),
  });
  TEST_RUNS_CASES.push({
    ...template,
    id: trcId++,
    test_run_id: id,
    status: 'skipped',
    duration,
    error: null,
    failure_cluster_id: null,
    retries: 0,
    repeat_each_index: 0,
    attempts: JSON.stringify([{ retry: 0, status: 'skipped', duration, startedAt: T }]),
    is_new_regression: 0,
    is_new_flaky: 0,
    line: caseDef.declLine,
    column: caseDef.declColumn,
    // `ENDED_AT_STOP_REASON` of `@piwitests/core/run-channel`, as the reporter's skip records it.
    test_annotations: [{ type: 'skip', description: 'Ended from Piwi' }],
    steps: [
      {
        title: 'Navigate',
        subtitle: '/cart',
        category: 'navigation',
        startTime: T + 400,
        duration: 600,
        location: `${line(1)}:16`,
      },
    ],
    locator_pages_payload_id: null,
    step_events: [
      {
        title: 'Before Hooks',
        category: 'hook',
        startedAt: T,
        duration: 360,
        status: 'passed',
        location: null,
        hooks: [
          { title: 'Fixture "context"', category: 'fixture', duration: 120 },
          { title: 'Fixture "page"', category: 'fixture', duration: 100 },
          { title: 'beforeEach hook', category: 'hook', duration: 140 },
        ],
      },
      {
        title: stop.title,
        category: 'pause',
        startedAt: T + stop.at,
        duration: stop.duration,
        status: 'breakpoint',
        location: `${line(stop.line)}:5`,
      },
      {
        title: 'After Hooks',
        category: 'hook',
        startedAt: T + afterHooksAt,
        duration: 200,
        status: 'passed',
        location: null,
        hooks: [
          { title: 'afterEach hook', category: 'hook', duration: 120 },
          { title: 'Fixture "page"', category: 'fixture', duration: 80 },
        ],
      },
    ],
    wasted_time_ms: 0,
    slowest_step: 'Navigate',
    slowest_step_duration: 600,
    web_vitals: null,
    page_state: null,
    ai_usage: null,
    console_logs: null,
    dialogs: null,
    aria_snapshot: null,
    aria_snapshot_json: null,
    aria_snapshot_payload_id: null,
    evidence_sources: null,
    code_reach_payload_id: null,
    coverage_payload_id: null,
    page_inventory_payload_id: null,
    resources: null,
    worker_index: 0,
    shard_index: null,
    started_at: T,
    did_not_run_reason: null,
    blocked_by: null,
    created_at: T,
  });
}

function collectAnchorSec() {
  let max = 0;
  // Fold a candidate timestamp into the running max, normalizing to seconds.
  const bump = (v, unit) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return;
    const s = unit === 'ms' ? Math.floor(v / 1000) : v;
    if (s > max) max = s;
  };

  // Tables whose created_at/updated_at are second-precision.
  for (const rows of [TAGS, PROJECTS, USERS, TEST_SUITES, TEST_CASES, FAILURE_CLUSTERS, FAILURE_DIAGNOSES]) {
    for (const r of rows) {
      bump(r.created_at, 's');
      bump(r.updated_at, 's');
    }
  }
  for (const r of MERGE_SUGGESTIONS) {
    bump(r.created_at, 's');
    bump(r.updated_at, 's');
  }
  for (const r of APP_SETTINGS) bump(r.updated_at, 's');
  for (const r of FAILURE_DIAGNOSIS_VERSIONS) bump(r.created_at, 's');
  for (const r of TEST_RUNS) {
    bump(r.start_time, 's');
    bump(r.created_at, 's');
    bump(r.updated_at, 's');
    bump(r.kept_at, 's');
  }
  for (const r of REPORTS) bump(r.created_at, 's');
  for (const r of ATTACHMENTS) bump(r.created_at, 's');

  // Millisecond-precision columns.
  for (const r of GROUPS) {
    bump(r.created_at, 'ms');
    bump(r.updated_at, 'ms');
  }
  for (const r of GROUP_MEMBERS) bump(r.created_at, 'ms');
  for (const r of ROLE_BINDINGS) bump(r.created_at, 'ms');
  for (const r of LOCATOR_SNAPSHOTS) bump(r.last_seen_at, 'ms');
  for (const r of CODE_REACH) bump(r.last_seen_at, 'ms');
  for (const r of ENTITY_LINKS) {
    bump(r.created_at, 'ms');
    bump(r.updated_at, 'ms');
  }
  for (const r of TEST_RUNS_CASES) {
    bump(r.started_at, 'ms');
    bump(r.created_at, 'ms');
    for (const e of r.steps || []) bump(e.startTime, 'ms');
    for (const e of r.step_events || []) bump(e.startedAt, 'ms');
    for (const e of r.console_logs || []) bump(e.timestamp, 'ms');
    for (const e of r.dialogs || []) bump(e.closedAt, 'ms');
    for (const e of JSON.parse(r.attempts ?? '[]')) bump(e.startedAt, 'ms');
  }
  for (const r of NETWORK_REQUESTS) {
    for (const e of r.server_logs || []) bump(e.timestamp, 'ms');
  }
  for (const r of TEST_RUNS) {
    for (const e of r.setup_steps || []) bump(e.startedAt, 'ms');
  }
  return max;
}

const ANCHOR_SEC = collectAnchorSec();

// ── Pull request runs (rng-free) ───────────────────────────────────────────
// The checkout repository's pull requests (`SCM_REPOS[1].pullRequests`) ran the multibranch job `checkout/PR-<n>` on
// their own branch, a few minutes after each commit: each run holds a main run's results for the spec file the change
// touches, moved to its own time. #412's run fails the checkout tests on cluster 1's disabled Pay button between that
// cluster's fix and its return on main; #418's first run passes the discount test on a retry, its second passes.
// Each run evaluated the merge gate and posted its comment, as `piwi gate` and pull-request feedback record them.
const GATE_POLICY = { failOnFlaky: true, maxNewRegressions: 0, maxUncoveredChanges: 0 };
/** The policy as `gate.post.ts` stores it: the request's rules with the defaults of the ones it left out. */
const STORED_GATE_POLICY = {
  requireTags: [],
  maxNewRegressions: GATE_POLICY.maxNewRegressions,
  failOnNewCluster: false,
  failOnFlaky: GATE_POLICY.failOnFlaky,
  requireExecuted: [],
  maxUncoveredChanges: GATE_POLICY.maxUncoveredChanges,
};
const PULL_REQUEST_RUNS = [];
const GATE_EVALUATIONS = [];
const PR_FEEDBACK_POSTS = [];
{
  const repo = SCM_REPOS[1];
  const pullRequest = (number) => repo.pullRequests.find((pr) => pr.number === number);
  const fileOf = new Map(TEST_CASES.map((c) => [c.id, c.file_path]));
  const finalsOf = finalAttemptsOf;
  /** The cluster each copied execution's original joined. */
  const sourceClusters = new Map();
  const unexpected = (row) => row.status === 'failed' || row.status === 'timedout';
  const baselineOf = runBaselineOf;
  const testKeyOf = (row) => `${row.test_case_id}|${row.browser_name ?? ''}`;
  const flaky = (row) => row.status === 'passed' && (row.passed_after_failure ?? row.retries > 0);

  /** A run of `pull` at `commit`, `minutesAfter` its commit: `source`'s executions of `file`, with their requests. */
  const pullRequestRun = (pull, commit, source, file, minutesAfter) => {
    const id = Math.max(...TEST_RUNS.map((r) => r.id)) + 1;
    let executionId = Math.max(...TEST_RUNS_CASES.map((c) => c.id));
    const startTime = Math.floor(Date.parse(commit.date) / 1000) + minutesAfter * 60;
    const rows = TEST_RUNS_CASES.filter((c) => c.test_run_id === source.id && fileOf.get(c.test_case_id) === file)
      .sort((a, b) => a.id - b.id)
      .map((row) => {
        // Ingest clusters each failure of the run (`Clusters of every other failure`).
        const copy = {
          ...row,
          id: ++executionId,
          test_run_id: id,
          failure_cluster_id: null,
          is_new_regression: 0,
          is_new_flaky: 0,
        };
        sourceClusters.set(copy, row.failure_cluster_id);
        for (const req of NETWORK_REQUESTS.filter((r) => r.test_runs_case_id === row.id)) {
          NETWORK_REQUESTS.push({ ...req, id: nrId++, test_runs_case_id: copy.id, test_run_id: id });
        }
        return copy;
      });
    if (rows.length === 0) throw new Error(`Run ${source.id} has no execution of ${file}`);
    const finals = finalsOf(rows);
    const count = (pick) => finals.filter(pick).length;
    const run = {
      id,
      project_id: source.project_id,
      status: finals.some(unexpected) ? 'failed' : 'passed',
      start_time: startTime,
      duration: 0,
      total_tests: finals.length,
      passed_tests: count((row) => row.status === 'passed'),
      failed_tests: count(unexpected),
      skipped_tests: count((row) => row.status === 'skipped'),
      did_not_run_tests: count((row) => row.status === 'didnotrun'),
      flaky_tests: count((row) => row.status === 'passed' && row.retries > 0),
      environment: source.environment,
      branch: pull.branch,
      label: null,
      metadata: {
        ci: { ...source.metadata.ci, buildNumber: null, jobName: `checkout/PR-${pull.number}`, buildUrl: null },
        scm: {
          commit: commit.sha,
          branch: pull.branch,
          author: commit.author,
          commitMessage: commit.message,
          prNumber: pull.number,
          baseBranch: pull.baseBranch,
        },
      },
      // `runOrigin(metadata)`: the metadata carries a CI record.
      origin: 'ci',
      commit_sha: commit.sha,
      stream_token: null,
      instance_id: null,
      playwright_version: source.playwright_version,
      reporter_version: source.reporter_version,
      is_full_run: 0,
      filter_details: JSON.stringify({ files: [file] }),
      created_at: startTime,
      updated_at: startTime,
    };
    const baseline = baselineOf(run);
    if (!baseline) throw new Error(`#${pull.number}’s run has no baseline`);
    settleRunDuration(run, rows);
    TEST_RUNS.push(run);
    TEST_RUNS_CASES.push(...rows);
    if (RUN_BASE_URLS.has(source.id)) RUN_BASE_URLS.set(id, RUN_BASE_URLS.get(source.id));
    // Its runner, server and browsers as the copied run recorded them.
    for (const snapshot of SNAPSHOTS_BY_RUN.get(source.id) ?? []) pushRunSnapshot(run, snapshot);
    const record = { pull, commit, run, rows, finals: finalsOf(rows), baseline };
    PULL_REQUEST_RUNS.push(record);
    return record;
  };

  /**
   * The gate's evaluation of a pull request run, from what `computeRunInsights` finds against its baseline: the tests
   * that failed where the baseline passed, and those flaky where it passed cleanly. Ingest marks them on the rows.
   */
  const evaluate = ({ pull, commit, run, finals, baseline }) => {
    const before = new Map(
      finalsOf(TEST_RUNS_CASES.filter((c) => c.test_run_id === baseline.id)).map((row) => [testKeyOf(row), row]),
    );
    const regressions = [];
    let newFlaky = 0;
    for (const row of finals) {
      const was = before.get(testKeyOf(row));
      if (!was) continue;
      if (unexpected(row) && !unexpected(was)) regressions.push(row);
      if (flaky(row) && was.status === 'passed' && !flaky(was)) newFlaky++;
      row.is_new_regression = unexpected(row) && !unexpected(was) ? 1 : 0;
      row.is_new_flaky = flaky(row) && was.status === 'passed' && !flaky(was) ? 1 : 0;
    }
    const clusterIds = [...new Set(regressions.map((row) => sourceClusters.get(row)))].sort((a, b) => a - b);
    const result = evaluateGatePolicy(
      {
        runId: run.id,
        runUrl: '',
        projectName: PROJECTS.find((p) => p.id === run.project_id).name,
        status: run.status,
        totalTests: run.total_tests,
        failedTests: run.failed_tests,
        newRegressions: regressions.length,
        newFlaky,
        newClusters: 0,
        failingByTag: {},
        unmatchedTags: [],
        quarantinedFailures: 0,
        quarantinedTotal: 0,
        flakyTests: run.flaky_tests,
      },
      GATE_POLICY,
    );
    const evaluatedAt = run.start_time * 1000 + run.duration + 40_000;
    const row = {
      id: GATE_EVALUATIONS.length + 1,
      project_id: run.project_id,
      run_id: run.id,
      commit_sha: commit.sha,
      pr_number: pull.number,
      policy: STORED_GATE_POLICY,
      policy_hash: gatePolicyHash(STORED_GATE_POLICY),
      passed: result.passed ? 1 : 0,
      verdict: result.verdict,
      violations: result.violations,
      // The changed files are outside what change coverage observes, so `maxUncoveredChanges` counts none of them.
      warnings: null,
      cluster_ids: clusterIds,
      source: 'cli',
      evaluated_at: evaluatedAt,
      pr_state: pull.state === 'open' ? 'open' : pull.state,
      pr_settled_at: null,
      overridden: 0,
      escaped_run_id: null,
      checked_at: null,
    };
    GATE_EVALUATIONS.push(row);
    // The comment Piwi keeps on the pull request, refreshed by each run.
    PR_FEEDBACK_POSTS.push({
      id: PR_FEEDBACK_POSTS.length + 1,
      project_id: run.project_id,
      run_id: run.id,
      provider: 'github',
      repository_url: repo.repositoryUrl,
      pr_number: pull.number,
      comment_id: String(2_184_330_000 + pull.number),
      statuses: [],
      fixes: [],
      created_at: evaluatedAt - 15_000,
      updated_at: evaluatedAt + 5_000,
    });
    return row;
  };
  // #412: the checkout tests of the run cluster 1 came back in, a little over an hour before it, after the fix.
  {
    const replay = CLUSTER_FIX_REPLAYS.get(1);
    const pull = pullRequest(412);
    const commit = pull.commits[0];
    const prRun = pullRequestRun(pull, commit, replay.regressedIn, 'tests/checkout/checkout.spec.ts', 13);
    if (!(prRun.run.start_time > replay.fix.start_time && runEndSec(prRun.run.id) < replay.regressedIn.start_time)) {
      throw new Error('#412 must run between cluster 1’s fix and its return');
    }
    const evaluation = evaluate(prRun);
    if (evaluation.verdict !== 'failed' || !evaluation.cluster_ids.includes(1)) {
      throw new Error('#412’s gate must fail on cluster 1’s new failures');
    }
    // Merged twenty minutes after its run, while its gate still failed; cluster 1 failed on main in the next run.
    const mergedAt = runEndSec(prRun.run.id) * 1000 + 20 * 60_000;
    if (mergedAt >= replay.regressedIn.start_time * 1000) throw new Error('#412 must merge before cluster 1 returns');
    Object.assign(evaluation, {
      pr_settled_at: mergedAt,
      overridden: 1,
      escaped_run_id: replay.regressedIn.id,
      checked_at: runEndSec(replay.regressedIn.id) * 1000 + 5 * 60_000,
    });
  }

  // #418: the cart tests, once with the discount test passing on a retry, then green.
  {
    const pull = pullRequest(418);
    const [head, first] = pull.commits;
    const cartRuns = TEST_RUNS.filter((r) => r.project_id === 1 && r.origin === 'ci' && r.branch === repo.defaultBranch)
      .sort((a, b) => b.start_time - a.start_time)
      .map((run) => ({
        run,
        finals: finalsOf(
          TEST_RUNS_CASES.filter(
            (c) => c.test_run_id === run.id && fileOf.get(c.test_case_id) === 'tests/checkout/cart.spec.ts',
          ),
        ),
      }))
      .filter(({ finals }) => finals.length > 0 && finals.every((row) => row.status === 'passed'));
    const flakySource = cartRuns.find(({ finals }) => finals.some((row) => row.retries > 0))?.run;
    const greenSource = cartRuns.find(({ finals }) => finals.every((row) => row.retries === 0))?.run;
    if (!flakySource || !greenSource) throw new Error('No main run to copy #418’s cart runs from');
    const firstRun = pullRequestRun(pull, first, flakySource, 'tests/checkout/cart.spec.ts', 14);
    if (evaluate(firstRun).verdict !== 'failed') throw new Error('#418’s first gate must fail on its flaky test');
    const headRun = pullRequestRun(pull, head, greenSource, 'tests/checkout/cart.spec.ts', 13);
    if (evaluate(headRun).verdict !== 'passed') throw new Error('#418’s second gate must pass');
    for (const evaluation of GATE_EVALUATIONS.filter((e) => e.pr_number === 418)) {
      evaluation.checked_at = runEndSec(headRun.run.id) * 1000 + 30 * 60_000;
    }
  }
}

// ── The checkout app's browser coverage (rng-free) ────────────────────────────
// The checkout app records its browser coverage on Chromium: each execution names the files of the pages it reached,
// each at the version its run's commit holds with the lines the browser ran, so the pass reuse forecast tells a failure
// with the code unchanged since a pass from one after a change. Per test and branch, the files of its executions in
// its latest run give its test coverage and the app files it reaches (`code_reach`), as the ingest stores both from
// one capture. Pull request runs get theirs at their own commit.
{
  const projectId = 1;
  const project = PROJECTS.find((p) => p.id === projectId);
  const latest = new Map();
  const runs = TEST_RUNS.filter((r) => r.project_id === projectId).sort(
    (a, b) => a.start_time - b.start_time || b.id - a.id,
  );
  for (const run of runs) {
    const branch = run.branch && run.branch !== project?.default_branch ? run.branch : '';
    for (const trc of TEST_RUNS_CASES) {
      if (trc.test_run_id !== run.id) continue;
      trc.coverage_payload_id = null;
      if (!run.commit_sha || (trc.status !== 'failed' && trc.status !== 'passed')) continue;
      if (trc.browser?.browserName !== 'chromium') continue;
      const steps = typeof trc.steps === 'string' ? JSON.parse(trc.steps) : (trc.steps ?? []);
      if (!steps.length) continue;
      const { title } = caseById.get(trc.test_case_id);
      const stop = trc.status === 'failed' ? testModelStepIndex(projectId, title, steps.at(-1).location) : -1;
      const files = checkoutFilesAt(testModelPages(projectId, title, stop), run.commit_sha);
      if (!files.length) continue;
      const ids = files.map((file) => fragmentId(projectId, { runtime: 'browser', ...file }, run.start_time));
      trc.coverage_payload_id = coveragePayloadId(projectId, ids, run.start_time);
      const key = `${trc.test_case_id}\x00${branch}`;
      const seen = latest.get(key);
      if (!seen || seen.run !== run) latest.set(key, { run, branch, testCaseId: trc.test_case_id, ids: new Set(ids) });
      else for (const id of ids) seen.ids.add(id);
    }
  }
  for (const { run, branch, testCaseId, ids } of latest.values()) {
    for (const id of [...ids].sort((a, b) => a - b)) {
      TEST_COVERAGE.push({
        id: TEST_COVERAGE.length + 1,
        project_id: projectId,
        test_case_id: testCaseId,
        branch,
        runtime: COVERAGE_FRAGMENTS[id - 1].runtime,
        fragment_id: id,
        last_seen_run_id: run.id,
        last_seen_at: run.start_time * 1000,
      });
    }
    for (const file of [...new Set([...ids].map((id) => COVERAGE_FRAGMENTS[id - 1].path))].sort()) {
      CODE_REACH.push({
        id: CODE_REACH.length + 1,
        project_id: projectId,
        test_case_id: testCaseId,
        branch,
        file,
        origin: 'client',
        last_seen_run_id: run.id,
        last_seen_at: run.start_time * 1000,
      });
    }
  }
}

/** A gate policy's hash, as `gatePolicyHash` stores it: its non-empty keys sorted, as JSON, SHA-256, 16 hex digits. */
function gatePolicyHash(policy) {
  const canonical = (value) => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .filter(
            (key) => !(value[key] == null || value[key] === false || (Array.isArray(value[key]) && !value[key].length)),
          )
          .map((key) => [key, canonical(value[key])]),
      );
    }
    return value;
  };
  return createHash('sha256')
    .update(JSON.stringify(canonical(policy)))
    .digest('hex')
    .slice(0, 16);
}

// ── Share links (rng-free) ─────────────────────────────────────────────────
// The QA lead shared cluster 2's investigation with the team that renamed the email field, the morning after it
// appeared: a link with no expiry, revoked minutes later for one that expires in 30 days, opened a few times since.
// The tokens are made up, so only their hashes and prefixes are stored, as minting stores them.
const SHARE_LINKS = [];
{
  const cluster = FAILURE_CLUSTERS.find((c) => c.id === 2);
  const firstSeenEnd = runEndSec(cluster.first_seen_run_id);
  const nextMorning = (Math.floor(firstSeenEnd / 86_400) + 1) * 86_400 + 9 * 3600 + 31 * 60;
  const link = (n, fields) => {
    const token = `psl_${createHash('sha256').update(`demo share link ${n}`).digest('hex')}`;
    SHARE_LINKS.push({
      id: n,
      project_id: cluster.project_id,
      entity_kind: 'cluster',
      entity_id: cluster.id,
      token_hash: createHash('sha256').update(token).digest('hex'),
      token_prefix: token.slice(4, 12),
      created_by: DEMO_QA_LEAD.id,
      expires_at: null,
      revoked_at: null,
      last_viewed_at: null,
      view_count: 0,
      ...fields,
    });
  };
  link(1, { created_at: nextMorning, revoked_at: nextMorning + 6 * 60 });
  link(2, {
    created_at: nextMorning + 7 * 60,
    expires_at: nextMorning + 7 * 60 + 30 * 86_400,
    last_viewed_at: ANCHOR_SEC - 20 * 3600,
    view_count: 6,
  });
  if (nextMorning + 7 * 60 >= ANCHOR_SEC - 20 * 3600)
    throw new Error('Cluster 2’s share link must be viewed after it was made');
}

// ── Hand-back outcomes and diagnosis ratings (rng-free) ────────────────────
// What became of what Piwi handed back over the 14 stored days, so the Analytics
// page's Hand-back outcomes section and the AI usage panel have something to
// read: locator heals adopted and verified, the auto-heal pull request still
// open, diagnoses rated and confirmed by the fix, failed gates with one
// pull request merged anyway that then failed again, and a flaky test Flake
// Lab proved fixed. Every row is placed before the anchor, so the rebase lands
// it in the past.
const HANDBACK_OUTCOMES = [];
const HEAL_ACTIONS = [];
{
  const anchorMs = ANCHOR_SEC * 1000;
  const DAY_MS = 86_400_000;
  const daysAgo = (days, hours = 0) => anchorMs - days * DAY_MS - hours * 3_600_000;
  const add = (row) => {
    const key = row.suggestion_key ?? '';
    HANDBACK_OUTCOMES.push({
      id: HANDBACK_OUTCOMES.length + 1,
      project_id: row.project_id ?? 1,
      kind: row.kind,
      subject_type: row.subject_type,
      subject_id: row.subject_id,
      suggestion_key: key,
      outcome: row.outcome,
      channel: row.channel ?? 'inferred',
      actor_user_id: null,
      actor_api_key_id: null,
      run_id: row.run_id ?? null,
      commit_sha: row.commit_sha ?? null,
      details: row.details ?? null,
      dedupe_key: [row.kind, `${row.subject_type}:${row.subject_id}`, key, row.outcome, row.run_id ?? ''].join('|'),
      created_at: Math.round(row.at),
    });
  };

  // Locator heals: 12 call sites given a replacement, 8 of them now use it, 6 passed since.
  const shopCases = TEST_CASES.filter((c) => c.project_id === 1).slice(0, 12);
  shopCases.forEach((testCase, i) => {
    const key = `heal-${i + 1}`;
    const details = {
      location: `${testCase.file_path}:${20 + i}:5`,
      failingLocator: "getByRole('button', { name: 'Submit' })",
      recommendedLocator: "getByRole('button', { name: 'Place order' })",
      recommendedSig: `demo-sig-${i + 1}`,
      failingRunId: 0,
    };
    const base = 13 - i;
    add({
      kind: 'locator-heal',
      subject_type: 'test-case',
      subject_id: testCase.id,
      suggestion_key: key,
      outcome: 'suggested',
      details,
      at: daysAgo(base),
    });
    if (i < 8) {
      add({
        kind: 'locator-heal',
        subject_type: 'test-case',
        subject_id: testCase.id,
        suggestion_key: key,
        outcome: 'applied',
        details: { ...details, label: 'matched-recommendation' },
        at: daysAgo(base - 1),
      });
    }
    if (i < 6) {
      add({
        kind: 'locator-heal',
        subject_type: 'test-case',
        subject_id: testCase.id,
        suggestion_key: key,
        outcome: 'verified',
        details,
        at: daysAgo(base - 1, -6),
      });
    }
  });

  // Auto-heal: the morning after cluster 2's email field first failed, the QA lead picked its replacement in the
  // snapshot picker, the field by its role and new name as healing recommends it, which `saveLocatorPick` stores first
  // among the call site's alternatives: the next failing full run of main queued the pull request, as
  // `maybeEnqueueHealAction` builds it, and it is still open.
  {
    const story = FAILURE_STORIES.find((s) => s.clusterId === 2);
    const [file, line] = story.captureLocation.split(':');
    const cluster = FAILURE_CLUSTERS.find((c) => c.id === 2);
    const pickedAt = (Math.floor(runEndSec(cluster.first_seen_run_id) / 86_400) + 1) * 86_400 + 9 * 3600 + 20 * 60;
    const failing = ALT_CHECKOUT_EMAIL_RENAMED.find((alt) => alt.locator === story.locator);
    const recommended = {
      locator: "getByRole('textbox', { name: 'Contact email' })",
      method: 'getByRole',
      args: { role: 'textbox', name: 'Contact email' },
      score: 90,
    };
    const pick = { ...recommended, pickedByUser: true, pickedAt: new Date(pickedAt * 1000).toISOString() };
    const snapshot = LOCATOR_SNAPSHOTS.find(
      (row) => row.test_case_id === 3 && row.alternatives === ALT_CHECKOUT_EMAIL_RENAMED,
    );
    if (!failing || !snapshot) throw new Error('Cluster 2’s call site has no snapshot to pick in');
    snapshot.alternatives = [pick, ...ALT_CHECKOUT_EMAIL_RENAMED.filter((alt) => alt.locator !== pick.locator)];
    snapshot.last_seen_at = Math.max(snapshot.last_seen_at, pickedAt * 1000);
    const run = TEST_RUNS.filter(
      (r) =>
        r.project_id === 1 &&
        r.origin === 'ci' &&
        r.is_full_run === 1 &&
        r.branch === SCM_REPOS[1].defaultBranch &&
        r.start_time > pickedAt &&
        TEST_RUNS_CASES.some((c) => c.test_run_id === r.id && c.failure_cluster_id === 2),
    ).sort((a, b) => a.start_time - b.start_time)[0];
    const failure = run && TEST_RUNS_CASES.find((c) => c.test_run_id === run.id && c.failure_cluster_id === 2);
    if (!SOURCE_FILES[file] || !failure) throw new Error('Cluster 2 has no failure after its pick to heal');
    // Its repository is the remote the reporter sends with the run (`Fixes as the server records them`).
    if (!run.metadata?.scm) throw new Error('Auto-heal takes a run that names its repository');
    const settings = APP_SETTINGS.find((row) => row.key === AUTO_HEAL_KEY).value;
    const testCase = TEST_CASES.find((c) => c.id === failure.test_case_id);
    const oldLine = SOURCE_FILES[file][Number(line) - 1];
    const edit = {
      filePath: file,
      line: Number(line),
      oldLine,
      newLine: oldLine.replace(story.locator, pick.locator),
      failingLocator: `${failing.method}(${JSON.stringify(failing.args)})`,
      suggestedLocator: pick.locator,
      score: pick.score,
      source: 'prior-run',
      pickedByUser: true,
      pickedAt: pick.pickedAt,
      clusterId: cluster.id,
      executionId: failure.id,
      testTitle: testCase.title,
      owner: testCase.owner ?? null,
    };
    const signature = healSignature([edit]);
    const queuedAt = runEndSec(run.id) * 1000 + 60_000;
    const openedAt = queuedAt + 2 * 60_000;
    const prNumber = 409;
    const result = {
      prNumber,
      prUrl: `${SCM_REPOS[1].repositoryUrl}/pull/${prNumber}`,
      commitSha: createHash('sha1').update(`heal ${signature}`).digest('hex'),
      // The branch names the run, set once the runs are numbered (`healActionRow`).
      branch: null,
    };
    HEAL_ACTIONS.push({
      id: 1,
      project_id: run.project_id,
      run_id: run.id,
      dedupe_key: healDedupeKey(run.project_id, signature),
      kind: 'open-pr',
      status: 'opened',
      attempts: 1,
      payload: {
        repositoryUrl: SCM_REPOS[1].repositoryUrl,
        provider: 'github',
        baseBranch: SCM_REPOS[1].defaultBranch,
        baseSha: run.commit_sha,
        branch: null,
        commitMessage: settings.commitMessage,
        title: settings.commitMessage,
        draft: settings.draft,
        verifyCommand: buildRerunPlan([{ filePath: testCase.file_path, title: testCase.title }]).command,
        edits: [edit],
      },
      result,
      error: null,
      scheduled_for: queuedAt,
      created_at: queuedAt,
      updated_at: openedAt,
      signature,
    });
    add({
      kind: 'auto-heal-pr',
      subject_type: 'heal-action',
      subject_id: 1,
      suggestion_key: healDedupeKey(run.project_id, signature),
      outcome: 'suggested',
      run_id: run.id,
      commit_sha: result.commitSha,
      details: { prNumber, prUrl: result.prUrl },
      at: openedAt,
    });
  }

  // Diagnoses: a fix that changed the file its diagnosis named verifies it, and
  // a failure after that fix records the regression.
  const verifiedClusterIds = [...CLUSTER_FIX_REPLAYS]
    .filter(([, replay]) => replay.landedAs === 'diagnosis-verified')
    .map(([clusterId]) => clusterId);
  for (const clusterId of verifiedClusterIds) {
    const cluster = FAILURE_CLUSTERS.find((c) => c.id === clusterId);
    const replay = CLUSTER_FIX_REPLAYS.get(clusterId);
    const diagnosis = FAILURE_DIAGNOSES.find((d) => d.cluster_id === clusterId);
    const details = { diagnosisId: diagnosis.id, provider: diagnosis.provider, model: diagnosis.model };
    // The live key carries the version's start time, which the rebase would leave stale here.
    const key = `${diagnosis.id}@demo`;
    add({
      project_id: cluster.project_id,
      kind: 'diagnosis',
      subject_type: 'cluster',
      subject_id: clusterId,
      suggestion_key: key,
      outcome: 'verified',
      run_id: replay.fix.id,
      commit_sha: cluster.fix_commit,
      details,
      at: runEndSec(replay.fix.id) * 1000,
    });
    if (replay.regressedIn) {
      add({
        project_id: cluster.project_id,
        kind: 'diagnosis',
        subject_type: 'cluster',
        subject_id: clusterId,
        suggestion_key: key,
        outcome: 'regressed',
        run_id: replay.regressedIn.id,
        commit_sha: replay.regressedIn.commit_sha,
        details,
        at: runEndSec(replay.regressedIn.id) * 1000,
      });
    }
  }

  // The gate: each failed evaluation of a pull request run, the pull request merged while its gate still failed, and
  // the failure it caught failing again on main.
  for (const evaluation of GATE_EVALUATIONS) {
    if (evaluation.verdict !== 'failed') continue;
    const rules = [...new Set(evaluation.violations.map((v) => v.rule))];
    const details = { prNumber: evaluation.pr_number, verdict: 'failed', rules };
    const base = { kind: 'gate', subject_type: 'gate-evaluation', subject_id: evaluation.id, details };
    const at = { run_id: evaluation.run_id, commit_sha: evaluation.commit_sha };
    add({ ...base, ...at, outcome: 'suggested', at: evaluation.evaluated_at });
    if (evaluation.overridden) add({ ...base, ...at, outcome: 'rejected', at: evaluation.pr_settled_at });
    const escape = TEST_RUNS.find((run) => run.id === evaluation.escaped_run_id);
    if (escape) {
      add({
        ...base,
        outcome: 'regressed',
        run_id: escape.id,
        commit_sha: escape.commit_sha,
        details: { ...details, clusterId: evaluation.cluster_ids[0], escapedRunId: escape.id },
        at: escape.start_time * 1000,
      });
    }
  }

  // Flake Lab: a verify run proved one flaky test fixed (not the one whose flake the lab reproduced).
  const verifiedFlake = TEST_CASES.filter((c) => c.project_id === 1 && c.id !== FLAKE_DEMO.caseId).at(-1);
  add({
    kind: 'flake-verify',
    subject_type: 'test-case',
    subject_id: verifiedFlake.id,
    suggestion_key: 'verify-1',
    outcome: 'verified',
    channel: 'cli',
    at: daysAgo(6),
  });
}

// Ratings on the diagnoses, and earlier versions of them, so the AI usage
// panel has a helpful share over enough ratings, and one version an agent
// recorded with the model it ran on.
{
  const RATINGS = { 1: 'up', 3: 'up', 6: 'down', 7: 'up', 10: 'up' };
  for (const d of FAILURE_DIAGNOSES) d.feedback = RATINGS[d.cluster_id] ?? null;
  FAILURE_DIAGNOSIS_VERSIONS[0].feedback = 'down';
  const stalePatch = {
    status: 'stale-file',
    filesChecked: 1,
    filesInPatch: 1,
    errors: ['The file changed since the diagnosis was written.'],
  };
  const EARLIER = [
    { clusterId: 3, minutes: -720, feedback: 'up', patch: appliesPatch },
    { clusterId: 3, minutes: -1440, feedback: 'down', patch: stalePatch },
    { clusterId: 6, minutes: -600, feedback: 'down', patch: stalePatch },
    { clusterId: 7, minutes: -480, feedback: 'up', patch: appliesPatch },
    { clusterId: 7, minutes: -960, feedback: 'up', patch: appliesPatch },
    { clusterId: 10, minutes: -300, feedback: 'up', patch: appliesPatch },
    { clusterId: 10, minutes: -900, feedback: null, patch: null },
  ];
  for (const v of EARLIER) {
    const current = FAILURE_DIAGNOSES.find((d) => d.cluster_id === v.clusterId);
    FAILURE_DIAGNOSIS_VERSIONS.push({
      id: FAILURE_DIAGNOSIS_VERSIONS.length + 1,
      diagnosis_id: current.id,
      cluster_id: v.clusterId,
      scope: 'cluster',
      test_runs_case_id: null,
      status: 'completed',
      provider: 'demo',
      model: 'demo-simulated',
      category: current.category,
      confidence: 'medium',
      summary: `Earlier take: ${current.summary}`,
      root_cause: current.root_cause,
      details: JSON.stringify({ ...JSON.parse(current.details), patchValidation: v.patch }),
      error: null,
      input_tokens: 900,
      output_tokens: 260,
      duration_ms: 2100,
      context_sha: null,
      feedback: v.feedback,
      created_at: diagnosisTs(v.clusterId, v.minutes),
    });
  }
  const agentBase = FAILURE_DIAGNOSES.find((d) => d.cluster_id === 3);
  const agentDetails = JSON.parse(agentBase.details);
  FAILURE_DIAGNOSIS_VERSIONS.push({
    id: FAILURE_DIAGNOSIS_VERSIONS.length + 1,
    diagnosis_id: agentBase.id,
    cluster_id: 3,
    scope: 'cluster',
    test_runs_case_id: null,
    status: 'completed',
    provider: 'agent',
    model: 'demo-agent',
    category: agentBase.category,
    confidence: 'high',
    summary: `Recorded by an agent: ${agentBase.summary}`,
    root_cause: agentBase.root_cause,
    details: JSON.stringify({
      ...agentDetails,
      patchValidation: undefined,
      suggestedFix: { ...agentDetails.suggestedFix, patchValidation: appliesPatch },
      recordedBy: { channel: 'mcp', userId: null, apiKeyId: null },
    }),
    error: null,
    input_tokens: null,
    output_tokens: null,
    duration_ms: null,
    context_sha: null,
    feedback: 'up',
    created_at: diagnosisTs(3, -200),
  });
}

// ── Flake-lab experiment (rng-free) ─────────────────────────────────────────
// Two days before the anchor, someone ran `piwi flake` on the checkout
// project's flaky test: the control stayed clean in 10 runs and delaying
// `GET /api/cart` to the failures' median reproduced it 3 times in 4. The arm
// carries the suspect id the flake profile gives the slow cart, so the
// Flakiness tab shows "reproduced 3/4" on that suspect and the flaky list its
// badge. The p-value is the one-sided Fisher exact test of 3/4 against 0/10.
const FLAKE_EXPERIMENTS = [];
const FLAKE_ARMS = [];
{
  const sorted = [...FLAKE_DEMO.failedCartMs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianMs = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const delayMs = Math.round(medianMs / 100) * 100;
  const route = 'GET /api/cart';
  const finishedAt = ANCHOR_SEC * 1000 - 2 * 24 * 60 * 60 * 1000;
  FLAKE_EXPERIMENTS.push({
    id: 1,
    project_id: 1,
    test_case_id: FLAKE_DEMO.caseId,
    kind: 'reproduce',
    commit_sha: FLAKE_DEMO.failureCommit,
    failure_commit_sha: FLAKE_DEMO.failureCommit,
    source: 'cli',
    machine: 'riley-laptop',
    playwright_project: 'chromium',
    verdict: 'reproduced',
    reproducing_arm_id: 2,
    verifies_arm_id: null,
    created_at: finishedAt - 3 * 60 * 1000,
    finished_at: finishedAt,
  });
  const arm = (id, position, fields) => ({
    id,
    experiment_id: 1,
    position,
    discarded_rounds: 0,
    other_failures: 0,
    ...fields,
  });
  FLAKE_ARMS.push(
    arm(1, 0, {
      arm_key: 'control',
      suspect_id: null,
      label: 'control',
      conditions: [],
      runs: 10,
      matching_failures: 0,
      stopped_early: 0,
      p_value: null,
      verdict: null,
    }),
    arm(2, 1, {
      arm_key: 'suspect-1',
      suspect_id: `slow-route:${route}`,
      label: `delay ${route} ${Number((delayMs / 1000).toFixed(1))} s`,
      conditions: [{ kind: 'delay', route, ms: delayMs, match: 'all' }],
      runs: 4,
      matching_failures: 3,
      stopped_early: 1,
      p_value: 4 / 364,
      verdict: 'reproduced',
    }),
  );
}

// ── Flake-lab experiments that verify a fix (rng-free) ──────────────────────
// Hours after the pagination test's last flake, the desktop app's "Reproduce
// this flake" delayed each suspect to its failures' median: the rows delay
// reproduced it 3 times in 5 against a clean control (p = 10/455, the one-sided
// Fisher exact test of 3/5 against 0/10), while the count delay failed once
// with the same error and twice with another (p = 10/20), so the count is ruled
// out. A first fix still failed its verify rerun; the second held for the 5
// runs a 3-in-5 rate needs, after the test's last retry-pass, so the test reads
// verified fixed, leaves the flaky ranking and its quarantine is proposed for release.
const FLAKE_FIX_COMMITS = {
  first: 'd1ce0f7a3b9e2c4d6f8a0b1c2d3e4f5a6b7c8d9e',
  second: '9b1d4e6f2a7c3e5d8f0a1b2c3d4e5f6a7b8c9d0e',
};
{
  const medianMs = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  };
  const delayArm = (route, failedMs) => {
    const ms = Math.round(medianMs(failedMs) / 100) * 100;
    return {
      label: `delay ${route} ${Number((ms / 1000).toFixed(1))} s`,
      suspect_id: `slow-route:${route}`,
      conditions: [{ kind: 'delay', route, ms, match: 'all' }],
    };
  };
  const rows = delayArm('GET /api/table/rows', FLAKE_FIX_DEMO.failedRowsMs);
  const count = delayArm('GET /api/table/count', FLAKE_FIX_DEMO.failedCountMs);
  const hour = 60 * 60 * 1000;
  const after = (hours) => FLAKE_FIX_DEMO.lastFlakeMs + hours * hour;
  if (after(28) > ANCHOR_SEC * 1000) throw new Error('The verified-fix experiments would finish after the seed anchor');

  const experiment = (id, fields) => ({
    id,
    project_id: 3,
    test_case_id: FLAKE_FIX_DEMO.caseId,
    failure_commit_sha: FLAKE_FIX_DEMO.failureCommit,
    playwright_project: 'Chromium',
    ...fields,
  });
  const arm = (id, experimentId, position, fields) => ({
    id,
    experiment_id: experimentId,
    position,
    discarded_rounds: 0,
    other_failures: 0,
    stopped_early: 0,
    p_value: null,
    verdict: null,
    ...fields,
  });
  const control = (id, experimentId, runs) =>
    arm(id, experimentId, 0, {
      arm_key: 'control',
      suspect_id: null,
      label: 'control',
      conditions: [],
      runs,
      matching_failures: 0,
    });

  FLAKE_EXPERIMENTS.push(
    experiment(2, {
      kind: 'reproduce',
      commit_sha: FLAKE_FIX_DEMO.failureCommit,
      source: 'desktop',
      machine: 'riley-laptop',
      verdict: 'reproduced',
      reproducing_arm_id: 4,
      verifies_arm_id: null,
      created_at: after(5),
      finished_at: after(5) + 6 * 60 * 1000,
    }),
    experiment(3, {
      kind: 'verify',
      commit_sha: FLAKE_FIX_COMMITS.first,
      source: 'cli',
      machine: 'riley-laptop',
      verdict: 'still-fails',
      reproducing_arm_id: 7,
      verifies_arm_id: 4,
      created_at: after(22),
      finished_at: after(22) + 2 * 60 * 1000,
    }),
    experiment(4, {
      kind: 'verify',
      commit_sha: FLAKE_FIX_COMMITS.second,
      source: 'cli',
      machine: 'riley-laptop',
      verdict: 'verified',
      reproducing_arm_id: 9,
      verifies_arm_id: 4,
      created_at: after(27),
      finished_at: after(27) + 3 * 60 * 1000,
    }),
  );
  FLAKE_ARMS.push(
    control(3, 2, 10),
    arm(4, 2, 1, {
      arm_key: 'suspect-1',
      ...rows,
      runs: 5,
      matching_failures: 3,
      stopped_early: 1,
      p_value: 10 / 455,
      verdict: 'reproduced',
    }),
    arm(5, 2, 2, {
      arm_key: 'suspect-2',
      ...count,
      runs: 10,
      matching_failures: 1,
      other_failures: 2,
      p_value: 10 / 20,
      verdict: 'not-reproduced',
    }),
    control(6, 3, 5),
    arm(7, 3, 1, {
      arm_key: 'verify',
      ...rows,
      runs: 2,
      matching_failures: 1,
      stopped_early: 1,
      verdict: 'still-fails',
    }),
    control(8, 4, 5),
    arm(9, 4, 1, {
      arm_key: 'verify',
      ...rows,
      runs: 5,
      matching_failures: 0,
      verdict: 'verified',
    }),
  );
}
// Delta between load time and the seed's anchor, computed by SQLite when the
// seed runs. Referenced from a temp table so every statement shares one value
// (a second-precision drift between statements would otherwise desync the ms
// columns from their JSON-embedded counterparts and skew the timeline).
const D = '(SELECT delta_sec FROM _rebase)';
const D_MS = `(SELECT delta_sec FROM _rebase) * 1000`;
/**
 * A day-keyed row's `day` (`analytics_daily_rollups`, `coverage_daily`), moved as the rebase moves its project's
 * nightly run on that day, so the days a project rolled up stay next to the runs it stores at any load time.
 */
const DAY_SHIFT_SQL = (() => {
  const nightly = Object.entries(PROJECT_CONFIGS)
    .map(([id, cfg]) => {
      const [h, m] = cfg.nightly.split(':').map(Number);
      return `WHEN ${id} THEN ${(h * 60 + m) * 60}`;
    })
    .join(' ');
  const midnight = `CAST(strftime('%s', day) AS INTEGER)`;
  return `date(day, printf('%+d days', (${midnight} + CASE project_id ${nightly} ELSE 0 END + ${D}) / 86400 - ${midnight} / 86400))`;
})();

// Shift a JSON array column's per-element ms timestamp (`$.field`) in place,
// preserving element order (json_each iterates in array order). Elements that
// carry no `$.field` (a did-not-run attempt's null `startedAt`) keep their
// value, so a shift never writes a null key. An untouched object goes through
// json(): SQLite 3.45 (libsql, which app:seed:dev and the server use) drops
// the JSON subtype of a bare `value` in a CASE branch, and json_group_array
// would then store the object as a quoted string.
const shiftJsonMs = (table, column, field) =>
  `UPDATE ${table} SET ${column} = (SELECT json_group_array(` +
  `CASE WHEN json_extract(value, '$.${field}') IS NOT NULL ` +
  `THEN json_set(value, '$.${field}', json_extract(value, '$.${field}') + ${D_MS}) ` +
  `WHEN type IN ('object', 'array') THEN json(value) ELSE value END) ` +
  `FROM json_each(${table}.${column})) ` +
  `WHERE ${column} IS NOT NULL AND json_valid(${column});`;

const REBASE_SQL = [
  '-- ── Rebase every timestamp to load time (see generator for rationale) ──────',
  `CREATE TEMP TABLE _rebase AS SELECT (CAST(strftime('%s', 'now') AS INTEGER) - ${ANCHOR_SEC}) AS delta_sec;`,
  '',
  '-- Second-precision timestamp columns',
  `UPDATE tags SET created_at = created_at + ${D}, updated_at = updated_at + ${D};`,
  `UPDATE projects SET created_at = created_at + ${D}, updated_at = updated_at + ${D};`,
  `UPDATE markers SET occurred_at = occurred_at + ${D}, created_at = created_at + ${D}, updated_at = updated_at + ${D};`,
  `UPDATE project_url_patterns SET created_at = created_at + ${D_MS}, updated_at = updated_at + ${D_MS};`,
  // archived_at is nullable; NULL + delta stays NULL.
  `UPDATE environments SET created_at = created_at + ${D}, updated_at = updated_at + ${D}, archived_at = archived_at + ${D};`,
  `UPDATE bug_reports SET created_at = created_at + ${D}, updated_at = updated_at + ${D}, closed_at = closed_at + ${D};`,
  `UPDATE bug_reproductions SET created_at = created_at + ${D};`,
  `UPDATE users SET created_at = created_at + ${D}, updated_at = updated_at + ${D};`,
  `UPDATE app_settings SET updated_at = updated_at + ${D};`,
  `UPDATE test_selections SET created_at = created_at + ${D}, updated_at = updated_at + ${D};`,
  `UPDATE reused_results SET created_at = created_at + ${D};`,
  `UPDATE test_suites SET created_at = created_at + ${D}, updated_at = updated_at + ${D};`,
  `UPDATE test_cases SET created_at = created_at + ${D}, updated_at = updated_at + ${D};`,
  // kept_at is nullable; NULL + delta stays NULL.
  `UPDATE test_runs SET start_time = start_time + ${D}, created_at = created_at + ${D}, updated_at = updated_at + ${D}, kept_at = kept_at + ${D};`,
  `UPDATE files SET created_at = created_at + ${D};`,
  `UPDATE case_payloads SET created_at = created_at + ${D};`,
  `UPDATE coverage_fragments SET created_at = created_at + ${D}, last_seen_at = last_seen_at + ${D};`,
  `UPDATE coverage_executable SET created_at = created_at + ${D};`,
  `UPDATE coverage_reports SET created_at = created_at + ${D}, updated_at = updated_at + ${D};`,
  `UPDATE coverage_daily SET day = ${DAY_SHIFT_SQL}, commit_seen_at = commit_seen_at + ${D}, computed_at = computed_at + ${D};`,
  `UPDATE analytics_daily_rollups SET day = ${DAY_SHIFT_SQL}, computed_at = computed_at + ${D};`,
  `UPDATE analytics_daily_error_types SET day = ${DAY_SHIFT_SQL}, computed_at = computed_at + ${D};`,
  // fix_landed_at and announced_at are nullable; NULL + delta stays NULL, so no guard is needed.
  `UPDATE failure_clusters SET created_at = created_at + ${D}, updated_at = updated_at + ${D}, fix_landed_at = fix_landed_at + ${D}, announced_at = announced_at + ${D};`,
  `UPDATE test_run_resource_reports SET updated_at = updated_at + ${D};`,
  `UPDATE test_run_environment_snapshots SET captured_at = captured_at + ${D};`,
  `UPDATE resource_findings SET first_seen_at = first_seen_at + ${D}, last_seen_at = last_seen_at + ${D}, created_at = created_at + ${D}, updated_at = updated_at + ${D}, fixed_at = fixed_at + ${D};`,
  `UPDATE quarantined_tests SET created_at = created_at + ${D}, released_at = released_at + ${D};`,
  `UPDATE failure_diagnoses SET created_at = created_at + ${D}, updated_at = updated_at + ${D};`,
  `UPDATE failure_diagnosis_versions SET created_at = created_at + ${D};`,
  `UPDATE cluster_merge_suggestions SET created_at = created_at + ${D}, updated_at = updated_at + ${D};`,
  `UPDATE api_keys SET created_at = created_at + ${D}, last_used_at = last_used_at + ${D};`,
  '',
  '-- Millisecond timestamp columns',
  `UPDATE test_runs_cases SET started_at = started_at + ${D_MS}, created_at = created_at + ${D_MS};`,
  `UPDATE network_requests SET start_time = start_time + ${D_MS};`,
  `UPDATE groups SET created_at = created_at + ${D_MS}, updated_at = updated_at + ${D_MS};`,
  `UPDATE group_members SET created_at = created_at + ${D_MS};`,
  // last_used_at is nullable; NULL + delta stays NULL.
  `UPDATE credentials SET created_at = created_at + ${D_MS}, rotated_at = rotated_at + ${D_MS}, last_used_at = last_used_at + ${D_MS};`,
  `UPDATE credential_uses SET created_at = created_at + ${D_MS}, last_at = last_at + ${D_MS};`,
  `UPDATE audit_events SET created_at = created_at + ${D_MS};`,
  `UPDATE credential_user_tokens SET created_at = created_at + ${D_MS}, tested_at = tested_at + ${D_MS}, last_used_at = last_used_at + ${D_MS};`,
  `UPDATE role_bindings SET created_at = created_at + ${D_MS};`,
  `UPDATE project_stars SET created_at = created_at + ${D_MS};`,
  `UPDATE notification_channels SET created_at = created_at + ${D_MS}, updated_at = updated_at + ${D_MS};`,
  // muted_until is nullable; NULL + delta stays NULL.
  `UPDATE subscriptions SET created_at = created_at + ${D_MS}, updated_at = updated_at + ${D_MS}, muted_until = muted_until + ${D_MS};`,
  `UPDATE run_targets SET created_at = created_at + ${D_MS}, last_seen_at = last_seen_at + ${D_MS};`,
  // matched_at is nullable; NULL + delta stays NULL.
  `UPDATE ci_dispatches SET created_at = created_at + ${D_MS}, matched_at = matched_at + ${D_MS}, updated_at = updated_at + ${D_MS};`,
  `UPDATE analytics_dashboards SET created_at = created_at + ${D_MS}, updated_at = updated_at + ${D_MS}, last_viewed_at = last_viewed_at + ${D_MS};`,
  `UPDATE assistant_conversations SET created_at = created_at + ${D_MS}, updated_at = updated_at + ${D_MS};`,
  `UPDATE assistant_messages SET created_at = created_at + ${D_MS};`,
  `UPDATE integration_connections SET created_at = created_at + ${D_MS}, updated_at = updated_at + ${D_MS};`,
  `UPDATE project_test_management SET created_at = created_at + ${D_MS}, updated_at = updated_at + ${D_MS};`,
  `UPDATE test_management_cases SET fetched_at = fetched_at + ${D_MS};`,
  `UPDATE test_management_catalog_reads SET fetched_at = fetched_at + ${D_MS};`,
  `UPDATE integration_actions SET created_at = created_at + ${D_MS}, finished_at = finished_at + ${D_MS}, ` +
    `result = json_set(result, '$.uploadStartedAt', json_extract(result, '$.uploadStartedAt') + ${D_MS}) ` +
    `WHERE json_extract(result, '$.uploadStartedAt') IS NOT NULL;`,
  `UPDATE integration_actions SET created_at = created_at + ${D_MS}, finished_at = finished_at + ${D_MS} ` +
    `WHERE json_extract(result, '$.uploadStartedAt') IS NULL;`,
  `UPDATE entity_links SET created_at = created_at + ${D_MS}, updated_at = updated_at + ${D_MS}, unfurled_at = unfurled_at + ${D_MS};`,
  `UPDATE locator_snapshots SET last_seen_at = last_seen_at + ${D_MS};`,
  `UPDATE handback_outcomes SET created_at = created_at + ${D_MS};`,
  // pr_settled_at and checked_at are nullable; NULL + delta stays NULL.
  `UPDATE gate_evaluations SET evaluated_at = evaluated_at + ${D_MS}, pr_settled_at = pr_settled_at + ${D_MS}, checked_at = checked_at + ${D_MS};`,
  `UPDATE pr_feedback_posts SET created_at = created_at + ${D_MS}, updated_at = updated_at + ${D_MS};`,
  // Seconds; expires_at, revoked_at and last_viewed_at are nullable, and NULL + delta stays NULL.
  `UPDATE share_links SET created_at = created_at + ${D}, expires_at = expires_at + ${D}, revoked_at = revoked_at + ${D}, last_viewed_at = last_viewed_at + ${D};`,
  `UPDATE heal_actions SET scheduled_for = scheduled_for + ${D_MS}, created_at = created_at + ${D_MS}, updated_at = updated_at + ${D_MS};`,
  `UPDATE code_reach SET last_seen_at = last_seen_at + ${D_MS};`,
  `UPDATE test_coverage SET last_seen_at = last_seen_at + ${D_MS};`,
  // Test Map tables are defined after ANCHOR_SEC is computed, so they add no
  // candidates to it; they are all stamped at BASE_START_MS, which the run
  // timestamps already bound. Nullable columns stay NULL.
  `UPDATE probes SET probed_at = probed_at + ${D_MS};`,
  `UPDATE flake_experiments SET created_at = created_at + ${D_MS}, finished_at = finished_at + ${D_MS};`,
  `UPDATE test_functions SET created_at = created_at + ${D_MS}, updated_at = updated_at + ${D_MS};`,
  `UPDATE graph_nodes SET last_seen_at = last_seen_at + ${D_MS}, created_at = created_at + ${D_MS}, pruned_at = pruned_at + ${D_MS};`,
  `UPDATE graph_edges SET last_seen_at = last_seen_at + ${D_MS}, created_at = created_at + ${D_MS};`,
  `UPDATE scenario_gaps SET created_at = created_at + ${D_MS}, updated_at = updated_at + ${D_MS}, accepted_at = accepted_at + ${D_MS}, covered_at = covered_at + ${D_MS}, closed_at = closed_at + ${D_MS}, snoozed_until = snoozed_until + ${D_MS};`,
  '',
  '-- ISO timestamps embedded in JSON columns',
  `UPDATE integration_actions SET payload = json_set(payload, '$.startedAt', ` +
    `strftime('%Y-%m-%dT%H:%M:%fZ', json_extract(payload, '$.startedAt'), '+' || ${D} || ' seconds'));`,
  `UPDATE test_runs SET metadata = json_set(metadata, '$.incident.decidedAt', ` +
    `strftime('%Y-%m-%dT%H:%M:%fZ', json_extract(metadata, '$.incident.decidedAt'), '+' || ${D} || ' seconds')) ` +
    `WHERE json_valid(metadata) AND json_extract(metadata, '$.incident.decidedAt') IS NOT NULL;`,
  `UPDATE locator_snapshots SET alternatives = json_set(alternatives, '$[0].pickedAt', ` +
    `strftime('%Y-%m-%dT%H:%M:%fZ', json_extract(alternatives, '$[0].pickedAt'), '+' || ${D} || ' seconds')) ` +
    `WHERE json_valid(alternatives) AND json_extract(alternatives, '$[0].pickedAt') IS NOT NULL;`,
  `UPDATE heal_actions SET payload = json_set(payload, '$.edits[0].pickedAt', ` +
    `strftime('%Y-%m-%dT%H:%M:%fZ', json_extract(payload, '$.edits[0].pickedAt'), '+' || ${D} || ' seconds')) ` +
    `WHERE json_valid(payload) AND json_extract(payload, '$.edits[0].pickedAt') IS NOT NULL;`,
  ...[0, 1].flatMap((shard) =>
    ['startTime', 'endTime'].map(
      (field) =>
        `UPDATE test_runs SET metadata = json_set(metadata, '$.shards[${shard}].${field}', ` +
        `strftime('%Y-%m-%dT%H:%M:%fZ', json_extract(metadata, '$.shards[${shard}].${field}'), '+' || ${D} || ' seconds')) ` +
        `WHERE json_valid(metadata) AND json_extract(metadata, '$.shards[${shard}].${field}') IS NOT NULL;`,
    ),
  ),
  `UPDATE analytics_dashboards SET definition = json_set(definition, '$.scope.period.start', ` +
    `date(json_extract(definition, '$.scope.period.start'), '+' || ${D} || ' seconds')) ` +
    `WHERE json_valid(definition) AND json_extract(definition, '$.scope.period.kind') = 'sprint';`,
  `UPDATE test_runs SET server_coverage_gaps = json_set(server_coverage_gaps, '$[0].at', ` +
    `strftime('%Y-%m-%dT%H:%M:%fZ', json_extract(server_coverage_gaps, '$[0].at'), '+' || ${D} || ' seconds')) ` +
    `WHERE json_valid(server_coverage_gaps) AND json_extract(server_coverage_gaps, '$[0].at') IS NOT NULL;`,
  '',
  '-- Millisecond timestamps embedded in JSON columns',
  shiftJsonMs('test_runs_cases', 'steps', 'startTime'),
  shiftJsonMs('test_runs_cases', 'step_events', 'startedAt'),
  shiftJsonMs('test_runs_cases', 'console_logs', 'timestamp'),
  shiftJsonMs('test_runs_cases', 'dialogs', 'closedAt'),
  shiftJsonMs('test_runs_cases', 'attempts', 'startedAt'),
  shiftJsonMs('test_runs', 'setup_steps', 'startedAt'),
  shiftJsonMs('network_requests', 'server_logs', 'timestamp'),
  `UPDATE test_run_resource_reports SET report = json_set(report, '$.timeline.startedAt', ` +
    `json_extract(report, '$.timeline.startedAt') + ${D_MS}) ` +
    `WHERE json_valid(report) AND json_extract(report, '$.timeline.startedAt') IS NOT NULL;`,
  '',
  'DROP TABLE _rebase;',
];

// ── Feature graph + scenario gaps ──────────────────────────────────────────
// A slice of the Test Map for the checkout project: a couple of observed nodes,
// their reaches edges, seen in the newest run on main, and the ranked gaps that
// fall out — enough for the gaps endpoints and the uncovered-changes section to
// render against real data. The uncovered changes are #418's: what its head
// commit changed that no test reached, and the file its first run left
// unreached and its second reached.
const gapRun = TEST_RUNS.filter(
  (r) => r.project_id === 1 && r.origin === 'ci' && r.branch === SCM_REPOS[1].defaultBranch,
).reduce(laterRun);
const orderNotes = PULL_REQUEST_RUNS.filter(({ pull }) => pull.number === 418);
const [orderNotesFirst, orderNotesHead] = orderNotes;
const orderNotesTicket = /\b[A-Z][A-Z0-9]+-\d+\b/.exec(orderNotesHead.pull.branch)[0];
/** `+additions −deletions` of a file over a pull request's commits up to `run`'s. */
const changeStats = ({ pull, commit }, filename) => {
  const files = pull.commits.slice(pull.commits.indexOf(commit)).flatMap((c) => c.files);
  const changed = files.filter((f) => f.filename === filename);
  return `+${changed.reduce((n, f) => n + f.additions, 0)} −${changed.reduce((n, f) => n + f.deletions, 0)}`;
};

/**
 * The runs the Test Map's detectors read (`loadEvidenceWindow`): a project's newest 30 CI runs on its default branch,
 * the environment incidents left out.
 */
const testMapWindow = (projectId) =>
  TEST_RUNS.filter(
    (run) =>
      run.project_id === projectId &&
      run.origin === 'ci' &&
      run.branch === (SCM_REPOS[projectId]?.defaultBranch ?? 'main') &&
      !run.metadata?.incident,
  )
    .sort((a, b) => b.start_time - a.start_time)
    .slice(0, 30);
/** How often a route answered in the Test Map's window, as its success-only detector counts it. */
const observedRouteCount = (projectId, method, path) => {
  const runIds = new Set(testMapWindow(projectId).map((run) => run.id));
  return NETWORK_REQUESTS.filter(
    (req) => runIds.has(req.test_run_id) && req.method === method && new URL(req.url).pathname === path,
  ).length;
};

/** The function catalog: the web-dashboard model's page objects and helpers. */
const TEST_FUNCTIONS = [];
const GRAPH_NODES = [
  {
    project_id: 1,
    kind: 'route',
    key: 'POST /api/orders',
    attrs: null,
    origin: 'observed',
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  {
    project_id: 1,
    kind: 'route',
    key: 'GET /api/cart',
    attrs: null,
    origin: 'observed',
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  {
    project_id: 1,
    kind: 'page',
    key: '/checkout',
    attrs: { url: 'https://shop.demo/checkout' },
    origin: 'observed',
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  // M2 breadth: a control no test targets, and a page linked but never visited.
  {
    project_id: 1,
    kind: 'control',
    key: 'button:Export invoices',
    attrs: { role: 'button' },
    origin: 'observed',
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  {
    project_id: 1,
    kind: 'page',
    key: '/billing/plans',
    attrs: { url: 'https://shop.demo/billing/plans' },
    origin: 'observed',
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  // M3 declared surface: an OpenAPI-declared route with documented error codes
  // that no test reaches — a "declared, never hit" blind spot.
  {
    project_id: 1,
    kind: 'route',
    key: 'DELETE /api/orders/:id',
    attrs: { declared: true, responses: [200, 401, 404, 409] },
    origin: 'openapi',
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  // M3 server probes: a handler and the dependency it calls — never probed.
  {
    project_id: 1,
    kind: 'handler',
    key: 'src/api/orders.post.ts',
    attrs: null,
    origin: 'observed',
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  {
    project_id: 1,
    kind: 'dependency',
    key: 'payments-svc',
    attrs: null,
    origin: 'observed',
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  // Features, from the `piwi:feature` tag on the tests: the feature map draws
  // one circle per feature and links the ones sharing a node.
  {
    project_id: 1,
    kind: 'feature',
    key: 'Checkout',
    attrs: { source: 'tag' },
    origin: 'observed',
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  {
    project_id: 1,
    kind: 'feature',
    key: 'Billing',
    attrs: { source: 'tag' },
    origin: 'observed',
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  {
    project_id: 1,
    kind: 'feature',
    key: 'Orders',
    attrs: { source: 'tag' },
    origin: 'observed',
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
];

const GRAPH_EDGES = [
  {
    project_id: 1,
    from_kind: 'test',
    from_key: '1',
    to_kind: 'route',
    to_key: 'POST /api/orders',
    kind: 'reaches',
    confidence: 1,
    origin: 'observed',
    evidence: { method: 'POST', status: 201 },
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  {
    project_id: 1,
    from_kind: 'test',
    from_key: '1',
    to_kind: 'route',
    to_key: 'GET /api/cart',
    kind: 'reaches',
    confidence: 1,
    origin: 'observed',
    evidence: { method: 'GET', status: 200 },
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  {
    project_id: 1,
    from_kind: 'test',
    from_key: '2',
    to_kind: 'route',
    to_key: 'GET /api/cart',
    kind: 'reaches',
    confidence: 1,
    origin: 'observed',
    evidence: { method: 'GET', status: 200 },
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  {
    project_id: 1,
    from_kind: 'test',
    from_key: '1',
    to_kind: 'page',
    to_key: '/checkout',
    kind: 'reaches',
    confidence: 1,
    origin: 'observed',
    evidence: null,
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  {
    project_id: 1,
    from_kind: 'commit',
    from_key: orderNotesFirst.commit.sha,
    to_kind: 'file',
    to_key: 'src/api/orders.post.ts',
    kind: 'changes',
    confidence: null,
    origin: 'observed',
    evidence: null,
    first_seen_run_id: orderNotesFirst.run.id,
    last_seen_run_id: orderNotesFirst.run.id,
    last_seen_at: runEndSec(orderNotesFirst.run.id) * 1000,
    created_at: runEndSec(orderNotesFirst.run.id) * 1000,
  },
  {
    project_id: 1,
    from_kind: 'ticket',
    from_key: orderNotesTicket,
    to_kind: 'file',
    to_key: 'src/api/orders.post.ts',
    kind: 'changes',
    confidence: null,
    origin: 'observed',
    evidence: null,
    first_seen_run_id: orderNotesFirst.run.id,
    last_seen_run_id: orderNotesHead.run.id,
    last_seen_at: runEndSec(orderNotesHead.run.id) * 1000,
    created_at: runEndSec(orderNotesFirst.run.id) * 1000,
  },
  // M2 breadth edges: the checkout page contains a control nobody targets and
  // links to a page nobody visits, and a probe showed the order route unnoticed.
  {
    project_id: 1,
    from_kind: 'page',
    from_key: '/checkout',
    to_kind: 'control',
    to_key: 'button:Export invoices',
    kind: 'contains',
    confidence: null,
    origin: 'observed',
    evidence: null,
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  {
    project_id: 1,
    from_kind: 'page',
    from_key: '/checkout',
    to_kind: 'page',
    to_key: '/billing/plans',
    kind: 'links',
    confidence: null,
    origin: 'observed',
    evidence: null,
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  {
    project_id: 1,
    from_kind: 'test',
    from_key: '1',
    to_kind: 'route',
    to_key: 'POST /api/orders',
    kind: 'checks',
    confidence: 0,
    origin: 'observed',
    evidence: { fault: 'status-500', outcome: 'not-noticed', level: 'client' },
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  // M3 server probes: the order route is handled by a file that calls a
  // dependency no probe has ever checked — an unprobed-dependency gap.
  {
    project_id: 1,
    from_kind: 'route',
    from_key: 'POST /api/orders',
    to_kind: 'handler',
    to_key: 'src/api/orders.post.ts',
    kind: 'handled-by',
    confidence: null,
    origin: 'observed',
    evidence: null,
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  {
    project_id: 1,
    from_kind: 'handler',
    from_key: 'src/api/orders.post.ts',
    to_kind: 'dependency',
    to_key: 'payments-svc',
    kind: 'calls',
    confidence: null,
    origin: 'observed',
    evidence: null,
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  // Feature → node groups edges. Checkout and Orders share the order route,
  // Checkout and Billing share the cart route, so the feature map links them.
  {
    project_id: 1,
    from_kind: 'feature',
    from_key: 'Checkout',
    to_kind: 'route',
    to_key: 'POST /api/orders',
    kind: 'groups',
    confidence: null,
    origin: 'observed',
    evidence: null,
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  {
    project_id: 1,
    from_kind: 'feature',
    from_key: 'Checkout',
    to_kind: 'route',
    to_key: 'GET /api/cart',
    kind: 'groups',
    confidence: null,
    origin: 'observed',
    evidence: null,
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  {
    project_id: 1,
    from_kind: 'feature',
    from_key: 'Checkout',
    to_kind: 'page',
    to_key: '/checkout',
    kind: 'groups',
    confidence: null,
    origin: 'observed',
    evidence: null,
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  {
    project_id: 1,
    from_kind: 'feature',
    from_key: 'Billing',
    to_kind: 'page',
    to_key: '/billing/plans',
    kind: 'groups',
    confidence: null,
    origin: 'observed',
    evidence: null,
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  {
    project_id: 1,
    from_kind: 'feature',
    from_key: 'Billing',
    to_kind: 'control',
    to_key: 'button:Export invoices',
    kind: 'groups',
    confidence: null,
    origin: 'observed',
    evidence: null,
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  {
    project_id: 1,
    from_kind: 'feature',
    from_key: 'Billing',
    to_kind: 'route',
    to_key: 'GET /api/cart',
    kind: 'groups',
    confidence: null,
    origin: 'observed',
    evidence: null,
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  {
    project_id: 1,
    from_kind: 'feature',
    from_key: 'Orders',
    to_kind: 'route',
    to_key: 'DELETE /api/orders/:id',
    kind: 'groups',
    confidence: null,
    origin: 'observed',
    evidence: null,
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
  {
    project_id: 1,
    from_kind: 'feature',
    from_key: 'Orders',
    to_kind: 'route',
    to_key: 'POST /api/orders',
    kind: 'groups',
    confidence: null,
    origin: 'observed',
    evidence: null,
    first_seen_run_id: gapRun.id,
    last_seen_run_id: gapRun.id,
    last_seen_at: BASE_START_MS,
    created_at: BASE_START_MS,
  },
];

// One probe outcome behind the not-noticed checks edge, for the probe ledger.
const PROBES = [
  {
    project_id: 1,
    test_case_id: 1,
    node_id: null,
    route_key: 'POST /api/orders',
    level: 'client',
    fault: 'status-500',
    applied: 1,
    outcome: 'not-noticed',
    handled: 'n/a',
    run_id: gapRun.id,
    evidence: { mutation: 'status-500' },
    probed_at: BASE_START_MS,
  },
];

const SCENARIO_GAPS = [
  {
    project_id: 1,
    kind: 'gap',
    detector: 'declared-never-hit',
    class: 'blind-spot',
    key: 'route:DELETE /api/orders/:id',
    title: 'Declared route DELETE /api/orders/:id — never reached',
    evidence: ['Declared in OpenAPI · 0 tests in 30 runs · documents 200, 401, 404, 409 — observed reach.'],
    factors: { churn: 0.4, age: 0.5, escapeHistory: 0.1, priority: 0.4 },
    status: 'open',
    created_at: BASE_START_MS,
    updated_at: BASE_START_MS,
  },
  {
    project_id: 1,
    kind: 'finding',
    detector: 'not-handled',
    class: 'unhandled',
    key: 'dependency:payments-svc @ POST /api/orders',
    title: 'payments-svc (via POST /api/orders): unhandled failure',
    evidence: [
      'A server probe made payments-svc (via POST /api/orders) fail; the application did not handle it (should complete checkout with credit card) — an error-state scenario is missing.',
    ],
    factors: { churn: 0.1, age: 0.1, escapeHistory: 0.1, priority: 0.3 },
    score: 0.3,
    test_case_id: 1,
    status: 'open',
    created_at: BASE_START_MS,
    updated_at: BASE_START_MS,
  },
  {
    project_id: 1,
    kind: 'gap',
    detector: 'unprobed-dependency',
    class: 'false-comfort',
    key: 'dependency:payments-svc',
    title: 'payments-svc is never probed',
    evidence: ['Called by 1 route · no probe has checked what happens when it fails — schedule a dependency probe.'],
    factors: { churn: 0.1, age: 0.1, escapeHistory: 0.1, priority: 0.1 },
    status: 'open',
    created_at: BASE_START_MS,
    updated_at: BASE_START_MS,
  },
  {
    project_id: 1,
    kind: 'gap',
    detector: 'changed-unreached',
    class: 'blind-spot',
    key: 'src/api/orders.post.ts',
    title: 'src/api/orders.post.ts changed but not reached',
    evidence: [
      `${changeStats(orderNotesHead, 'src/api/orders.post.ts')} · no test in run #${orderNotesHead.run.id} or in the last 30 runs — observed reach.`,
    ],
    factors: { churn: 0.9, age: 0.8, escapeHistory: 1, priority: 0.7 },
    ticket: orderNotesTicket,
    test_run_id: orderNotesHead.run.id,
    pr_number: orderNotesHead.pull.number,
    status: 'open',
    created_at: runEndSec(orderNotesFirst.run.id) * 1000,
    updated_at: runEndSec(orderNotesHead.run.id) * 1000,
  },
  {
    project_id: 1,
    kind: 'gap',
    detector: 'fixed-without-test',
    class: 'blind-spot',
    key: 'bug:2',
    title: 'Bug report #2 was fixed without a regression test: Gift card balance shown twice',
    evidence: ['Closed on /checkout · no test names it — commit its recorded steps as a test (piwi:bug 2).'],
    factors: { churn: 0.1, age: 0.1, escapeHistory: 1, priority: 0.1 },
    status: 'open',
    created_at: BASE_START_MS,
    updated_at: BASE_START_MS,
  },
  {
    project_id: 1,
    kind: 'gap',
    detector: 'changed-unreached',
    class: 'blind-spot',
    key: 'src/api/cart.ts',
    title: 'src/api/cart.ts changed but not reached',
    evidence: [
      `${changeStats(orderNotesFirst, 'src/api/cart.ts')} · no test in run #${orderNotesFirst.run.id} or in the last 30 runs — observed reach.`,
    ],
    factors: { churn: 0.6, age: 0.5, escapeHistory: 0.1, priority: 0.5 },
    ticket: orderNotesTicket,
    test_run_id: orderNotesFirst.run.id,
    pr_number: orderNotesFirst.pull.number,
    status: 'closed',
    close_reason: 'acted-on',
    closed_by_run_id: orderNotesHead.run.id,
    closed_at: runEndSec(orderNotesHead.run.id) * 1000,
    created_at: runEndSec(orderNotesFirst.run.id) * 1000,
    updated_at: runEndSec(orderNotesHead.run.id) * 1000,
  },
  {
    project_id: 1,
    kind: 'gap',
    detector: 'single-covering-test',
    class: 'fragile',
    key: 'route:POST /api/orders',
    title: 'Only one test reaches route POST /api/orders',
    evidence: [
      'Only should complete checkout with credit card reaches this — observed reach. A second scenario would make it resilient.',
    ],
    factors: { churn: 0.1, age: 0.1, escapeHistory: 0.1, priority: 0.4 },
    test_case_id: 1,
    status: 'open',
    created_at: BASE_START_MS,
    updated_at: BASE_START_MS,
  },
  {
    project_id: 1,
    kind: 'gap',
    detector: 'success-only',
    class: 'blind-spot',
    key: 'GET /api/cart',
    title: 'GET /api/cart: no error path under test',
    evidence: [
      `Observed ${observedRouteCount(1, 'GET', '/api/cart')} times over the last 30 runs, always 200 — observed reach, no error path exercised.`,
    ],
    factors: { churn: 0.1, age: 0.1, escapeHistory: 0.1, priority: 0.1 },
    status: 'open',
    created_at: BASE_START_MS,
    updated_at: BASE_START_MS,
  },
  {
    project_id: 1,
    kind: 'gap',
    detector: 'not-noticed',
    class: 'false-comfort',
    key: 'route:POST /api/orders',
    title: 'Tests pass when POST /api/orders breaks',
    evidence: [
      'A probe (status-500) on POST /api/orders did not make any test fail — assert the effect the request should have.',
    ],
    factors: { churn: 0.9, age: 0.8, escapeHistory: 1, priority: 0.7 },
    status: 'open',
    created_at: BASE_START_MS,
    updated_at: BASE_START_MS,
  },
  {
    project_id: 1,
    kind: 'gap',
    detector: 'control-nobody-exercises',
    class: 'blind-spot',
    key: 'control:button:Export invoices',
    title: 'No test exercises control button:Export invoices',
    evidence: ['On 1 page · no locator targets it — observed reach.'],
    factors: { churn: 0.1, age: 0.1, escapeHistory: 0.1, priority: 0.1 },
    status: 'open',
    created_at: BASE_START_MS,
    updated_at: BASE_START_MS,
  },
  {
    project_id: 1,
    kind: 'gap',
    detector: 'reachable-unvisited',
    class: 'blind-spot',
    key: 'page:/billing/plans',
    title: '/billing/plans is linked but never visited',
    evidence: ['Linked from 1 page · never navigated to — observed reach.'],
    factors: { churn: 0.1, age: 0.1, escapeHistory: 0.1, priority: 0.1 },
    status: 'open',
    created_at: BASE_START_MS,
    updated_at: BASE_START_MS,
  },
  {
    // Accepted ten days before the gap run but no test was written — past the
    // one-week cutoff of the Home "accepted gaps not yet written" inbox queue.
    // Its subject route has no reaches edge, so it stays in the queue until the
    // test lands.
    project_id: 1,
    kind: 'gap',
    detector: 'single-covering-test',
    class: 'fragile',
    key: 'route:GET /api/orders/:id/receipt',
    title: 'Only one test reaches route GET /api/orders/:id/receipt',
    evidence: ['Only views an order receipt reaches this — observed reach. A second scenario would make it resilient.'],
    factors: { churn: 0.3, age: 0.4, escapeHistory: 0.1, priority: 0.4 },
    status: 'accepted',
    accepted_at: BASE_START_MS - 10 * 86_400_000,
    created_at: BASE_START_MS - 12 * 86_400_000,
    updated_at: BASE_START_MS - 10 * 86_400_000,
  },
];

// A gap's score as the detectors rank it (`scoreGap` in shared/handlers/scenario-gaps.ts):
// the detector's confidence × the geometric mean of the four exposure factors. A finding
// keeps its own score, severity × exposure.
const SEEDED_GAP_CONFIDENCE = {
  'declared-never-hit': 0.7,
  'unprobed-dependency': 0.4,
  'changed-unreached': 0.9,
  'fixed-without-test': 0.7,
  'single-covering-test': 0.5,
  'success-only': 1,
  'not-noticed': 0.8,
  'control-nobody-exercises': 0.4,
  'reachable-unvisited': 0.5,
};
for (const gap of SCENARIO_GAPS) {
  if (gap.kind !== 'gap') continue;
  const { churn, age, escapeHistory, priority } = gap.factors;
  const exposure = Math.pow(churn * age * escapeHistory * priority, 1 / 4);
  gap.score = Math.round(SEEDED_GAP_CONFIDENCE[gap.detector] * exposure * 10000) / 10000;
}

// The web-dashboard Test Map: a whole admin console against a ten-test suite, from
// the model in shared/demo/demo-test-map.mjs.
{
  const proj = DEMO_PROJECTS.find((p) => p.id === WEB_DASHBOARD_PROJECT_ID);
  const caseIds = new Map(proj.cases.map((c) => [c.title, caseIdByKey.get(`${proj.id}\x00${c.file}\x00${c.title}`)]));
  const features = new Map(proj.cases.map((c, i) => [c.title, demoTestMeta(c.file, i)?.feature ?? null]));
  const runIds = TEST_RUNS.filter((r) => r.project_id === proj.id)
    .sort((a, b) => a.start_time - b.start_time || b.id - a.id)
    .map((r) => r.id);
  // The users handler let a defect escape: a commit a cluster's fix landed in changed it.
  const escapedFixCommit = FAILURE_CLUSTERS.filter((c) => c.project_id === proj.id && c.fix_commit)
    .map((c) => SCM_REPOS[proj.id].commits.find((commit) => commit.sha === c.fix_commit))
    .find((commit) => commit?.files.some((file) => file.filename === 'api/Users/UsersEndpoints.cs'))?.sha;
  const map = buildWebDashboardTestMap({ caseIds, runIds, features, escapedFixCommit, at: BASE_START_MS });
  GRAPH_NODES.push(...map.nodes);
  GRAPH_EDGES.push(...map.edges);
  PROBES.push(...map.probes);
  SCENARIO_GAPS.push(...map.gaps);
  TEST_FUNCTIONS.push(...map.functions);
  // The checkout's payment helper, as a scan of its spec helpers finds it: each of its calls a step of the pattern.
  const helper = SOURCE_FILES['tests/helpers/payment.ts'];
  const calls = helper
    .slice(helper.findIndex((line) => line.includes('function fillPaymentDetails(')))
    .map((line) => /page\.(getByLabel|getByRole)\('([^']+)'(?:, \{ name: '([^']+)' \})?\)\.(fill|click)\(/.exec(line))
    .filter(Boolean)
    .map(([, by, first, name, action]) => ({
      action,
      target: by === 'getByRole' ? { role: first, name } : { role: 'textbox', name: first },
    }));
  if (calls.length !== 4) throw new Error('fillPaymentDetails no longer fills the card and clicks Pay');
  TEST_FUNCTIONS.push({
    project_id: 1,
    name: 'fillPaymentDetails',
    kind: 'helper',
    module: '../helpers/payment',
    receiver: null,
    import_name: null,
    params: [],
    returns_page: 0,
    url_pattern: '**/checkout',
    steps: calls,
    param_sources: [],
    source: 'scanned',
    confidence: 1,
    created_at: BASE_START_MS,
    updated_at: BASE_START_MS,
  });
  // A changed file no test reached, among the files the combined coverage holds: the Coverage
  // tab's Gaps view names its lines run, and the Code view's tree counts it.
  SCENARIO_GAPS.push({
    project_id: proj.id,
    kind: 'gap',
    detector: 'changed-unreached',
    class: 'blind-spot',
    key: 'src/composables/usePagination.ts',
    title: 'src/composables/usePagination.ts changed but not reached',
    evidence: [`+18 −4 · no test in run #${runIds.at(-1)} or in the last 30 runs — observed reach.`],
    factors: { churn: 0.5, age: 0.3, escapeHistory: 0.1, priority: 0.4 },
    score: 0.2433,
    test_run_id: runIds.at(-1),
    status: 'open',
    created_at: BASE_START_MS,
    updated_at: BASE_START_MS,
  }); // What the coverage detectors raise on this project's combined and per-test coverage, at the covered commit.
  const coveredAt = TEST_RUNS.find((run) => RUN_COVERAGE.some((row) => row.run_id === run.id)).commit_sha.slice(0, 7);
  const FLOOR_FACTORS = { churn: 0.1, age: 0.1, escapeHistory: 0.1, priority: 0.1 };
  const codeGap = (detector, cls, key, title, evidence, score, testCaseId = null, factors = FLOOR_FACTORS) =>
    SCENARIO_GAPS.push({
      project_id: proj.id,
      kind: 'gap',
      detector,
      class: cls,
      key,
      title,
      evidence: [evidence],
      factors,
      score,
      test_case_id: testCaseId,
      test_run_id: runIds.at(-1),
      status: 'open',
      created_at: BASE_START_MS,
      updated_at: BASE_START_MS,
    });
  codeGap(
    'code-not-executed',
    'blind-spot',
    'src/components/UsersTable.vue',
    '1 of 2 functions of src/components/UsersTable.vue no suite runs',
    `Functions at lines 17–27 · no suite ran them at ${coveredAt}: dead code, or a test to write.`,
    0.55 * 0.1,
  );
  codeGap(
    'code-not-executed',
    'blind-spot',
    'src/composables/usePagination.ts',
    '1 of 2 functions of src/composables/usePagination.ts no suite runs',
    `Functions at lines 17–27 · no suite ran them at ${coveredAt}: dead code, or a test to write.`,
    0.55 * 0.1,
  );
  codeGap(
    'code-not-executed',
    'blind-spot',
    'src/pages/users/index.vue',
    '1 of 2 functions of src/pages/users/index.vue no suite runs',
    `Functions at lines 17–27 · no suite ran them at ${coveredAt}: dead code, or a test to write.`,
    0.55 * 0.1,
  );
  codeGap(
    'single-covering-function',
    'fragile',
    'api/Organizations/OrganizationEndpoints.cs',
    '1 function of api/Organizations/OrganizationEndpoints.cs runs under one test only',
    'Only updates the organization name runs the functions at lines 34–67: a second test would make them resilient.',
    0.05,
    caseIds.get('updates the organization name'),
  );
  codeGap(
    'single-covering-function',
    'fragile',
    'api/Preferences/PreferencesEndpoints.cs',
    '2 functions of api/Preferences/PreferencesEndpoints.cs run under one test only',
    'Only toggles dark mode runs the functions at lines 24–32, 34–63: a second test would make them resilient.',
    0.05,
    caseIds.get('toggles dark mode'),
  );
  codeGap(
    'single-covering-function',
    'fragile',
    'api/Users/UsersEndpoints.cs',
    '1 function of api/Users/UsersEndpoints.cs runs under one test only',
    'Only invites a user by email runs the functions at lines 45–65: a second test would make them resilient.',
    // A fixing commit touched the file: escape history 1.
    0.5 * Math.pow(0.1 * 0.1 * 1 * 0.1, 1 / 4),
    caseIds.get('invites a user by email'),
    { churn: 0.1, age: 0.1, escapeHistory: 1, priority: 0.1 },
  );
  // The demo's source of UsersEndpoints.cs read at the commit: UpdateUser ran, its not-found answer never did.
  codeGap(
    'error-path-not-executed',
    'blind-spot',
    'api/Users/UsersEndpoints.cs',
    '1 error path of api/Users/UsersEndpoints.cs never run',
    'Line 59 · return TypedResults.NotFound(); · its function ran, this never did.',
    0.7 * Math.pow(0.1 * 0.1 * 1 * 0.1, 1 / 4),
    null,
    { churn: 0.1, age: 0.1, escapeHistory: 1, priority: 0.1 },
  );
}

// ── Environment change markers (rng-free) ───────────────────────────────────
// What `syncEnvironmentMarkersForRun` writes as each run finishes: against the
// previous run of its project on the same branch and environment (every seeded
// label resolves to one),
// incident runs left out on both sides, one marker per kind that changed, none
// for a project that declines markers.
{
  const declinesMarkers = new Set(PROJECTS.filter((p) => p.capabilities?.markers === 'declined').map((p) => p.id));
  const eligible = TEST_RUNS.filter((run) => !incidentRunIds.has(run.id) && !declinesMarkers.has(run.project_id)).sort(
    (a, b) => a.start_time - b.start_time || a.id - b.id,
  );
  for (const run of eligible) {
    const prev = eligible
      .filter(
        (p) =>
          p.project_id === run.project_id &&
          p.start_time < run.start_time &&
          seedEnvironmentId(p.project_id, p.environment) === seedEnvironmentId(run.project_id, run.environment) &&
          (p.branch ?? null) === (run.branch ?? null),
      )
      .at(-1);
    if (!prev) continue;
    for (const change of environmentChangeMarkers(
      SNAPSHOTS_BY_RUN.get(prev.id) ?? [],
      SNAPSHOTS_BY_RUN.get(run.id) ?? [],
    )) {
      ENVIRONMENT_MARKERS.push({
        project_id: run.project_id,
        occurred_at: run.start_time,
        label: change.label,
        description: change.description,
        category: change.category,
        environment: run.environment ?? null,
        source: 'auto',
        run_id: run.id,
        created_at: run.start_time,
        updated_at: run.start_time,
      });
    }
  }
}

// The v2.4.0 release marker, linked to the run it keeps.
const releaseRun = TEST_RUNS.find((r) => r.keep_source === 'marker');
const RELEASE_MARKERS = releaseRun
  ? [
      {
        id: MARKERS.length + 1,
        project_id: releaseRun.project_id,
        occurred_at: releaseRun.start_time,
        label: releaseRun.keep_reason,
        description: 'Tagged and shipped from this run.',
        category: 'release',
        environment: null,
        source: 'manual',
        run_id: releaseRun.id,
        created_at: releaseRun.start_time,
        updated_at: releaseRun.start_time,
      },
    ]
  : [];

// The two earlier checkout releases, so the release-cycle periods have cycles to resolve: v2.2.0 and v2.3.0, on the
// runs their versions were tagged from, oldest first.
const EARLIER_RELEASES = TEST_RUNS.filter(
  (run) => run.project_id === 1 && RUN_EVENTS.get(run.id)?.release && run.id !== releaseRun?.id,
)
  .sort((a, b) => a.start_time - b.start_time)
  .map((run, i) => ({
    id: MARKERS.length + RELEASE_MARKERS.length + i + 1,
    project_id: 1,
    occurred_at: run.start_time,
    label: RUN_EVENTS.get(run.id).release,
    description: 'Tagged and shipped.',
    category: 'release',
    environment: null,
    source: 'manual',
    run_id: null,
    created_at: run.start_time,
    updated_at: run.start_time,
  }));

// ── Test selections ─────────────────────────────────────────────────────────
// A `smoke` selection in every project (the first test of each spec file
// carries the tag), so a test filter by selection key resolves across projects.
const SELECTIONS = PROJECTS.map((project, i) => ({
  id: i + 1,
  project_id: project.id,
  key: 'smoke',
  name: 'Smoke tests',
  description: 'The first test of every spec file, tagged @smoke.',
  definition: JSON.stringify({ include: [{ tags: ['smoke'] }] }),
  version: 1,
  created_by: 1,
  created_at: ts('2025-04-01T09:00:00Z'),
  updated_at: ts('2025-04-01T09:00:00Z'),
}));

// ── Saved dashboards ────────────────────────────────────────────────────────
// A shared checkout dashboard over the smoke tests and a two-week sprint, and a
// private one breaking wasted CI minutes down by browser. Definitions follow
// `DashboardDefinition` (shared/analytics/dashboards.ts). The sprint started ten
// days before the newest day, and its start date moves with the runs when the
// seed is rebased, so the current sprint always holds ten days of them.
const DASHBOARD_SCOPE = {
  comparison: { kind: 'previous' },
  granularity: 'auto',
  defaultBranchOnly: true,
  fullRunsOnly: true,
};
const SAVED_DASHBOARDS = [
  {
    id: 1,
    name: 'Checkout team',
    description: 'The checkout smoke tests, sprint by sprint.',
    owner_id: 1,
    visibility: 'shared',
    definition: JSON.stringify({
      v: 1,
      scope: {
        ...DASHBOARD_SCOPE,
        period: {
          kind: 'sprint',
          offset: 0,
          start: new Date(NEWEST_DAY_MS - 10 * 86_400_000).toISOString().slice(0, 10),
          lengthDays: 14,
        },
        comparison: { kind: 'previous-unit' },
        projectIds: [1],
        selection: 'smoke',
      },
      bands: [
        {
          title: 'This sprint',
          description: 'The smoke tests of the checkout suite against the previous sprint.',
          widgets: [
            {
              key: 'headline',
              type: 'stats',
              size: 'full',
              options: { metrics: ['test-pass-rate', 'flaky-tests', 'wasted-ci-minutes', 'open-failure-causes'] },
            },
            {
              key: 'pass-rate',
              type: 'metric',
              size: 'full',
              title: 'Smoke pass rate',
              options: { metric: 'test-pass-rate', display: 'line' },
            },
            { key: 'flaky', type: 'list', size: 'half', options: { source: 'flaky-tests', limit: 5 } },
            { key: 'releases', type: 'markers', size: 'half', options: { categories: ['release', 'deploy'] } },
          ],
        },
        {
          title: 'Notes',
          widgets: [
            {
              key: 'note',
              type: 'text',
              size: 'full',
              options: {
                markdown:
                  '**Sprint goal**: keep the smoke tests green on `main`.\n\n- Payment provider rollout: watch the PayPal flow\n- Ask in #checkout-quality before quarantining a test',
              },
            },
          ],
        },
      ],
    }),
    created_at: BASE_START_MS - 10 * 24 * 60 * 60 * 1000,
    updated_at: BASE_START_MS - 2 * 24 * 60 * 60 * 1000,
    updated_by: 1,
    last_viewed_at: BASE_START_MS - 60 * 60 * 1000,
  },
  {
    id: 2,
    name: 'Wasted CI by browser',
    description: null,
    owner_id: 1,
    visibility: 'private',
    definition: JSON.stringify({
      v: 1,
      scope: { ...DASHBOARD_SCOPE, period: { kind: 'rolling', days: 30 } },
      bands: [
        {
          title: 'Where the minutes go',
          widgets: [
            {
              key: 'wasted-by-browser',
              type: 'metric',
              size: 'full',
              title: 'Wasted CI minutes by browser',
              options: { metric: 'wasted-ci-minutes', display: 'bar', breakdown: 'browser', top: 5 },
            },
            {
              key: 'wasted-by-project',
              type: 'metric',
              size: 'half',
              options: { metric: 'wasted-ci-minutes', display: 'table', breakdown: 'project' },
            },
            { key: 'wasted', type: 'wasted-time', size: 'half' },
          ],
        },
      ],
    }),
    created_at: BASE_START_MS - 5 * 24 * 60 * 60 * 1000,
    updated_at: BASE_START_MS - 5 * 24 * 60 * 60 * 1000,
    updated_by: 1,
    last_viewed_at: null,
  },
];

// ── An assistant conversation ─────────────────────────────────────────────
// One question the demo's default persona asked the assistant on the users
// table cluster, and its answer: what it read (the tools it called, with their
// one-line summaries) and the card of the cluster it links. The assistant
// panel lists it under Conversations, and its guide anchors open it there.
// Every fact the answer states is read from the cluster's story and its seeded
// row: the row counts from the story's error, the page size from the endpoints
// file it traces to, the patch from its diagnosis and the fix from the row.
const USERS_STORY = storyByClusterId(10);
const USERS_FAILURE = USERS_STORY.failingCases[0];
const USERS_CLUSTER_ROW = FAILURE_CLUSTERS.find((c) => c.id === USERS_STORY.clusterId);
const USERS_ENDPOINTS_FILE = USERS_STORY.appFiles[0];
const USERS_CLUSTER = { type: 'cluster', id: USERS_STORY.clusterId, label: USERS_FAILURE.title };

/** The number the users story states where `pattern` matches `text`; throws when it no longer does. */
function usersStoryNumber(pattern, text, what) {
  const match = pattern.exec(text);
  if (!match) throw new Error(`The users table story no longer states ${what}`);
  return Number(match[1]);
}

const USERS_ROWS_EXPECTED = usersStoryNumber(/^Expected: (\d+)$/m, USERS_FAILURE.error, 'the rows it expects');
const USERS_ROWS_RECEIVED = usersStoryNumber(/^Received: (\d+)$/m, USERS_FAILURE.error, 'the rows it finds');
const USERS_API_PAGE_SIZE = usersStoryNumber(
  /DefaultPageSize = (\d+);/,
  SOURCE_FILES[USERS_ENDPOINTS_FILE].join('\n'),
  'the API default page size',
);
const USERS_ANSWER_LEADS = [
  `The suspect lines are in \`${USERS_ENDPOINTS_FILE}\``,
  USERS_STORY.diagnosis?.fix?.patch ? 'the stored diagnosis suggests a patch' : null,
  USERS_CLUSTER_ROW.fix_landed_run_id ? 'the fix has since landed' : null,
].filter(Boolean);
const USERS_ANSWER =
  `[${USERS_CLUSTER.label}](piwi:cluster/${USERS_CLUSTER.id}) expects ${USERS_ROWS_EXPECTED} rows, the header ` +
  `and ${USERS_ROWS_EXPECTED - 1} users, and finds ${USERS_ROWS_RECEIVED}. Pagination moved to the server, and ` +
  `the users endpoint pages with the API default page size, ${USERS_API_PAGE_SIZE}, when a request names no ` +
  `page size, and the users table names none. ` +
  `${new Intl.ListFormat('en', { type: 'conjunction' }).format(USERS_ANSWER_LEADS)}.`;
const ASKED_AT_MS = (ANCHOR_SEC - 3 * 60 * 60) * 1000;
const ASSISTANT_CONVERSATIONS = [
  {
    id: 1,
    owner_id: DEFAULT_DEMO_USER.id,
    title: 'Why does the users table test fail?',
    created_at: ASKED_AT_MS,
    updated_at: ASKED_AT_MS + 9000,
  },
];
const ASSISTANT_MESSAGES = [
  {
    id: 1,
    conversation_id: 1,
    role: 'user',
    content: { blocks: [{ kind: 'text', text: 'Why does the users table test fail?' }] },
    context: {
      route: `/failure-clusters/${USERS_CLUSTER.id}`,
      page: '/failure-clusters/[id]',
      params: { id: String(USERS_CLUSTER.id) },
      projectId: USERS_STORY.projectId,
    },
    status: 'completed',
    created_at: ASKED_AT_MS,
  },
  {
    id: 2,
    conversation_id: 1,
    role: 'assistant',
    content: {
      blocks: [
        { kind: 'text', text: USERS_ANSWER },
        { kind: 'entity', id: 'users-cluster', entity: USERS_CLUSTER, status: USERS_CLUSTER_ROW.status },
      ],
    },
    tool_calls: [
      {
        name: 'get_cluster',
        arguments: { clusterId: USERS_CLUSTER.id },
        summary: `Get cluster (clusterId ${USERS_CLUSTER.id})`,
        entities: [USERS_CLUSTER],
      },
      {
        name: 'get_fix_plan',
        arguments: { clusterId: USERS_CLUSTER.id },
        summary: `Get fix plan (clusterId ${USERS_CLUSTER.id})`,
      },
    ],
    provider: 'demo',
    model: 'demo',
    status: 'completed',
    duration_ms: 9000,
    created_at: ASKED_AT_MS + 9000,
  },
];

// ── Final attempts ─────────────────────────────────────────────────────────
// Each execution stores whether it is the final attempt of its run, test,
// project and repetition, as ingest keeps it (`settleFinalAttempts`): the
// highest retry, the higher id of two with as many.
{
  const finalByResult = new Map();
  for (const row of TEST_RUNS_CASES) {
    const key = `${row.test_run_id}|${row.test_case_id}|${row.browser_name ?? ''}|${row.repeat_each_index ?? 0}`;
    const final = finalByResult.get(key);
    if (!final || row.retries > final.retries || (row.retries === final.retries && row.id > final.id)) {
      finalByResult.set(key, row);
    }
  }
  const finals = new Set(finalByResult.values());
  for (const row of TEST_RUNS_CASES) row.final_attempt = finals.has(row) ? 1 : 0;
}

// ── Passed after a failure ─────────────────────────────────────────────────
// Each final attempt stores whether it passed after an earlier attempt of its
// result failed or timed out, as ingest sets it (`fillAttemptHistories`,
// `isFlakyExecution`): the earlier entries of its attempt history, else the
// earlier stored attempts of its result. A pass on a retry with neither is one.
// An earlier attempt carries no verdict (`settleFinalAttempts`).
{
  const unexpected = (status) => status === 'failed' || status === 'timedout' || status === 'timedOut';
  const byResult = new Map();
  for (const row of TEST_RUNS_CASES) {
    const key = `${row.test_run_id}|${row.test_case_id}|${row.browser_name ?? ''}|${row.repeat_each_index ?? 0}`;
    const list = byResult.get(key);
    if (list) list.push(row);
    else byResult.set(key, [row]);
  }
  for (const [key, rows] of byResult) {
    for (const row of rows) {
      const retries = row.retries ?? 0;
      if (row.status !== 'passed' || retries === 0 || !row.final_attempt) {
        row.passed_after_failure = 0;
        continue;
      }
      const history = typeof row.attempts === 'string' ? JSON.parse(row.attempts) : row.attempts;
      const earlier =
        Array.isArray(history) && history.length > 0
          ? history.filter((a) => (a?.retry ?? 0) < retries).map((a) => a?.status)
          : byResult
              .get(key)
              .filter((other) => (other.retries ?? 0) < retries)
              .map((other) => other.status);
      row.passed_after_failure = earlier.length === 0 || earlier.some(unexpected) ? 1 : 0;
    }
  }
}

// ── Worker lanes (rng-free) ────────────────────────────────────────────────
// Each execution stores its worker's lane (`parallel_index`), as the reporter
// sends Playwright's `parallelIndex`. A seeded worker runs its shard's lane
// from start to end, never started again, so its lane is its index.
for (const row of TEST_RUNS_CASES) row.parallel_index = row.worker_index ?? null;

// ── Configured projects (rng-free) ─────────────────────────────────────────
// Each run's metadata lists the Playwright projects its executions ran
// (`htmlReport.projects`, as the reporter records the config's projects), with
// each project's browser and viewport and the run's baseURL, so the list and
// the executions' `browser_name` agree.
{
  const browsersByRun = new Map();
  for (const row of [...TEST_RUNS_CASES].sort((a, b) => a.id - b.id)) {
    if (!browsersByRun.has(row.test_run_id)) browsersByRun.set(row.test_run_id, []);
    browsersByRun.get(row.test_run_id).push(row.browser);
  }
  for (const run of TEST_RUNS) {
    const browsers = browsersByRun.get(run.id);
    if (!browsers) continue;
    run.metadata = { ...run.metadata, htmlReport: demoHtmlReport(browsers, RUN_BASE_URLS.get(run.id) ?? null) };
  }
}

// ── Pass reuse (rng-free) ─────────────────────────────────────────────────
// A web-dashboard run whose pass reuse plan skipped every test: Playwright ran
// none, and each test stands in through its newest first-attempt pass in an
// earlier run, so the run page shows its Reused row. It runs on a feature
// branch an hour before the project's newest run, so the default branch's
// analyses (the Test Map's drift among them) never read it.
const REUSED_RESULTS = [];
{
  const PLAN_ID = 1;
  const runs = TEST_RUNS.filter((r) => r.project_id === 5).sort((a, b) => b.start_time - a.start_time);
  const [newest] = runs;
  if (newest) {
    const id = Math.max(...TEST_RUNS.map((r) => r.id)) + 1;
    const startTime = newest.start_time - 3600;
    const runById = new Map(runs.map((r) => [r.id, r]));
    for (const testCase of TEST_CASES.filter((c) => c.project_id === 5)) {
      const [pass] = TEST_RUNS_CASES.filter(
        (c) =>
          c.test_case_id === testCase.id &&
          c.status === 'passed' &&
          !c.retries &&
          runById.has(c.test_run_id) &&
          runById.get(c.test_run_id).start_time < startTime,
      ).sort((a, b) => runById.get(b.test_run_id).start_time - runById.get(a.test_run_id).start_time);
      if (!pass) continue;
      const source = runById.get(pass.test_run_id);
      REUSED_RESULTS.push({
        id: REUSED_RESULTS.length + 1,
        run_id: id,
        test_case_id: testCase.id,
        projects: [pass.browser_name ?? 'Chromium'],
        source_run_id: source.id,
        source_execution_ids: [pass.id],
        source_commit: source.commit_sha ?? '0'.repeat(40),
        plan_id: PLAN_ID,
        created_at: startTime,
      });
    }
    if (REUSED_RESULTS.length > 0) {
      TEST_RUNS.push({
        ...newest,
        id,
        start_time: startTime,
        duration: 9000,
        status: 'passed',
        total_tests: 0,
        passed_tests: 0,
        failed_tests: 0,
        skipped_tests: 0,
        flaky_tests: 0,
        did_not_run_tests: 0,
        avg_test_duration: null,
        p90_test_duration: null,
        is_full_run: 0,
        reused_count: REUSED_RESULTS.length,
        label: 'Plan: full, every test reused',
        created_at: startTime,
        updated_at: startTime + 9,
        branch: 'feature/pass-reuse',
        metadata: {
          ...newest.metadata,
          scm: { ...newest.metadata?.scm, branch: 'feature/pass-reuse' },
          htmlReport: { ...newest.metadata?.htmlReport, projects: [] },
          // A build of the same job that reports no build page.
          ci: newest.metadata?.ci && { ...newest.metadata.ci, buildUrl: undefined },
          piwiPlan: { id: PLAN_ID },
        },
      });
    }
  }
}

// ── CI dispatches ──────────────────────────────────────────────────────────
// Two clusters' Re-run in CI, as the cluster page's "Last re-run" line shows them: each through the action the server
// picks for the run it re-runs (`rerunActionOf`), whose job runs its configured branch, with the arguments a dispatch
// builds from its failures there. Cluster 6's went out two hours after its fix landed, and the one-test re-run it started passed: it
// carries the dispatch id as its origin ref, as a job that passes `PIWI_ORIGIN_REF` on reports it. Cluster 3's went out
// half an hour after a failure more than eight hours before the newest run, and no run answered it within the window.
const CI_DISPATCHES = [];
{
  const newestRunMs = Math.max(...TEST_RUNS.map((r) => r.start_time)) * 1000;
  const fileOf = new Map(TEST_CASES.map((c) => [c.id, c.file_path]));
  /** The arguments a dispatch builds from a cluster's failures in a run: each test at its line, then its projects. */
  const rerunArgs = (clusterId, sourceRunId) => {
    const failures = TEST_RUNS_CASES.filter(
      (c) => c.test_run_id === sourceRunId && c.failure_cluster_id === clusterId,
    ).sort((a, b) => b.id - a.id);
    const latest = new Map();
    for (const c of failures) {
      const key = `${c.test_case_id}|${c.browser_name ?? ''}`;
      if (!latest.has(key)) latest.set(key, c);
    }
    const cases = [...latest.values()];
    const specs = [...new Set(cases.map((c) => `"/${fileOf.get(c.test_case_id)}:${c.line}"`))];
    const projects = [...new Set(cases.map((c) => c.browser_name).filter(Boolean))];
    return {
      args: specs.join(' ') + projects.map((p) => ` --project="${p}"`).join(''),
      files: [...new Set(cases.map((c) => fileOf.get(c.test_case_id)))].sort(),
      tests: cases.length,
      cases,
    };
  };
  const dispatchOf = (clusterId, id, source, at) => {
    const project = PROJECTS.find((p) => p.id === source.project_id);
    const action = rerunActionOf(project.id, source.environment);
    const named = rerunArgs(clusterId, source.id);
    return {
      row: {
        id,
        project_id: project.id,
        action_id: action.id,
        action_name: action.name,
        origin: 'page',
        kind: 'tests',
        source_run_id: source.id,
        cluster_id: clusterId,
        test_case_id: null,
        provider: 'ci-server',
        preset: 'jenkins',
        ref: null,
        inputs: JSON.stringify(
          Object.fromEntries(action.inputs.map((i) => [i.name, i.kind === 'fixed' ? i.value : i.default])),
        ),
        args: named.args,
        files: JSON.stringify(named.files),
        tests: named.tests,
        url: jenkinsJobUrl(action.target.fields.job),
        provider_run_id: null,
        state: 'unreported',
        detail: null,
        run_id: null,
        by_user_id: DEFAULT_DEMO_USER.id,
        by_name: DEFAULT_DEMO_USER.name,
        created_at: at,
        matched_at: null,
        updated_at: at + 6 * 3600 * 1000,
      },
      action,
      named,
    };
  };

  // Cluster 6: re-run from its last failing run two hours after its fix landed, answered by a one-test run.
  {
    const cluster = FAILURE_CLUSTERS.find((c) => c.id === 6);
    const source = TEST_RUNS.find((r) => r.id === cluster.last_seen_run_id);
    const landed = TEST_RUNS.find((r) => r.id === cluster.fix_landed_run_id);
    const at = landed.start_time * 1000 + 2 * 3600 * 1000;
    const { row, action, named } = dispatchOf(6, '5d1c0a0000000006', source, at);
    if (at + 10 * 60 * 1000 > newestRunMs) throw new Error('Cluster 6’s re-run would start after the newest run');
    // Past every run and execution the generator made, so no other id moves.
    const rerunId = Math.max(...TEST_RUNS.map((r) => r.id)) + 1;
    let executionId = Math.max(...TEST_RUNS_CASES.map((c) => c.id));
    const startTime = Math.floor((at + 4 * 60 * 1000) / 1000);
    // One worker runs the named tests one after the other, after the run's setup.
    let clockMs = startTime * 1000 + 1500;
    const executions = named.cases.map((failed) => {
      // A pass of the same test in the same project, as the re-run's own execution, at the re-run's time.
      const pass = TEST_RUNS_CASES.find(
        (c) =>
          c.test_case_id === failed.test_case_id &&
          c.browser_name === failed.browser_name &&
          c.status === 'passed' &&
          !c.retries,
      );
      if (!pass) throw new Error(`No passing execution of test ${failed.test_case_id} to re-run`);
      const execution = {
        ...pass,
        id: ++executionId,
        test_run_id: rerunId,
        worker_index: 0,
        parallel_index: 0,
        shard_index: null,
        is_new_regression: 0,
        is_new_flaky: 0,
      };
      // Its requests, as the pass made them, at the re-run's time.
      const requests = NETWORK_REQUESTS.filter((nr) => nr.test_runs_case_id === pass.id).map((nr) => ({
        ...nr,
        id: nrId++,
        test_runs_case_id: execution.id,
        test_run_id: rerunId,
      }));
      NETWORK_REQUESTS.push(...requests);
      shiftExecution(execution, clockMs - pass.started_at, requests);
      clockMs = execution.started_at + (execution.duration ?? 0) + SEED_WORKER_GAP_MS;
      return execution;
    });
    const duration = clockMs - SEED_WORKER_GAP_MS + 900 - startTime * 1000;
    const metadata = {
      ...source.metadata,
      ci: { ...source.metadata.ci, buildNumber: null, jobName: action.target.fields.job, buildUrl: null },
      piwiOrigin: { kind: 'ci-rerun', ref: row.id },
    };
    TEST_RUNS.push({
      id: rerunId,
      project_id: source.project_id,
      status: 'passed',
      start_time: startTime,
      duration,
      total_tests: executions.length,
      passed_tests: executions.length,
      failed_tests: 0,
      skipped_tests: 0,
      did_not_run_tests: 0,
      flaky_tests: 0,
      environment: source.environment,
      branch: source.branch,
      label: null,
      metadata,
      origin: 'ci-rerun',
      commit_sha: source.commit_sha,
      stream_token: null,
      instance_id: null,
      playwright_version: source.playwright_version,
      reporter_version: source.reporter_version,
      is_full_run: 0,
      filter_details: null,
      created_at: startTime,
      updated_at: startTime + Math.ceil(duration / 1000),
    });
    TEST_RUNS_CASES.push(...executions);
    CI_DISPATCHES.push({
      ...row,
      // The build's page, set in `numberJobBuilds`.
      url: null,
      state: 'ended',
      run_id: rerunId,
      matched_at: startTime * 1000,
      updated_at: startTime * 1000 + duration,
    });
  }

  // Cluster 3: re-run from a failure more than eight hours before the newest run; nothing answered it.
  {
    const failed = clusterStats[3].failedRuns.find((r) => r.startMs <= newestRunMs - 8 * 60 * 60 * 1000);
    if (!failed) throw new Error('Cluster 3 has no failure eight hours before the newest run');
    const source = TEST_RUNS.find((r) => r.id === failed.runId);
    CI_DISPATCHES.push(dispatchOf(3, '5d1c0a0000000003', source, failed.startMs + 30 * 60 * 1000).row);
  }
}

// ── Clusters of every other failure (rng-free) ─────────────────────────────
// Ingest gives every failed result with an error a cluster (`assignFailureClusters`): a failed attempt of a test that
// passed on retry, a failure of an environment incident and a failure no story tells alike. In time order, each joins
// its project's cluster of the same fingerprint, or opens one, first seen in its run. A run from an editor joins
// without counting an occurrence or moving the cluster's runs, as `cluster-occurrences` reads it, and announces
// nothing, nor does an environment incident.
{
  const runById = new Map(TEST_RUNS.map((run) => [run.id, run]));
  const unclustered = TEST_RUNS_CASES.filter(
    (c) => c.error && c.failure_cluster_id == null && !['passed', 'skipped', 'interrupted'].includes(c.status),
  ).sort(
    (a, b) =>
      runById.get(a.test_run_id).start_time - runById.get(b.test_run_id).start_time ||
      (a.started_at ?? 0) - (b.started_at ?? 0) ||
      a.id - b.id,
  );
  for (const execution of unclustered) {
    const run = runById.get(execution.test_run_id);
    const counts = run.origin !== 'editor';
    const announces = counts && !run.metadata?.incident;
    const fp = await computeDemoFingerprint(execution.error);
    let cluster = FAILURE_CLUSTERS.find((c) => c.project_id === run.project_id && c.fingerprint === fp.fingerprint);
    if (!cluster) {
      cluster = {
        id: Math.max(...FAILURE_CLUSTERS.map((c) => c.id)) + 1,
        project_id: run.project_id,
        fingerprint: fp.fingerprint,
        signature: fp.signature,
        error_type: fp.errorType,
        selector: fp.selector,
        sample_error: execution.error,
        status: 'open',
        triage_note: null,
        first_seen_run_id: run.id,
        last_seen_run_id: run.id,
        occurrences: 0,
        announced_at: announces ? run.start_time : null,
        created_at: run.start_time,
        updated_at: run.start_time,
      };
      FAILURE_CLUSTERS.push(cluster);
    }
    execution.failure_cluster_id = cluster.id;
    if (!counts) continue;
    cluster.occurrences++;
    const first = runById.get(cluster.first_seen_run_id);
    const last = runById.get(cluster.last_seen_run_id);
    if (run.start_time < first.start_time) {
      cluster.first_seen_run_id = run.id;
      cluster.created_at = run.start_time;
      if (announces) cluster.announced_at = run.start_time;
    }
    if (run.start_time > last.start_time) cluster.last_seen_run_id = run.id;
    cluster.updated_at = Math.max(cluster.updated_at, run.start_time);
  }
}

// ── Fixes as the server records them (rng-free) ────────────────────────────
// The reporter sends the repository's remote with each run, which fix verification reads the range of a fix from.
// Over the final runs, every cluster's fixes are replayed (`replayFixVerification`): a story cluster's must be the
// ones its resolution columns already hold, and any other cluster takes its own. Beside each fix the server checks a
// diagnosis-verified fix's commit against the diagnosed patch (`patchValidationAtFix`) and raises an incidental-catch
// gap when the fixing change names a cause none of the cluster's tests is about (`server/utils/incidental-catch.ts`).
{
  for (const run of TEST_RUNS) {
    const repo = SCM_REPOS[run.project_id];
    if (repo && run.metadata?.scm) run.metadata.scm.remoteUrl = repo.repositoryUrl;
  }
  const executionsByRun = executionsByRunOf(TEST_RUNS_CASES);
  const casesById = new Map(TEST_CASES.map((c) => [c.id, c]));
  const sameRun = (a, b) => (a?.id ?? null) === (b?.id ?? null);
  for (const cluster of FAILURE_CLUSTERS) {
    const story = FAILURE_STORIES.find((s) => s.clusterId === cluster.id);
    const input = story
      ? storyFixInput(story)
      : { projectId: cluster.project_id, clusterId: cluster.id, diagnosedFiles: [] };
    const replay = replayFixVerification(input, executionsByRun, configuredProjectNames);
    if (story) {
      const early = CLUSTER_FIX_REPLAYS.get(cluster.id);
      const same =
        sameRun(early.fix, replay.fix) &&
        early.verification === replay.verification &&
        sameRun(early.regressedIn, replay.regressedIn) &&
        sameRun(early.flakeEvidence, replay.flakeEvidence);
      if (!same) throw new Error(`Cluster ${cluster.id}: the final runs record another fix than its story's`);
    } else {
      cluster.flake_evidence_run_id = replay.flakeEvidence?.id ?? null;
      if (replay.fix) {
        const firstStart = TEST_RUNS.find((run) => run.id === cluster.first_seen_run_id).start_time;
        Object.assign(cluster, {
          fix_landed_run_id: replay.fix.id,
          fix_landed_at: replay.fix.start_time,
          fix_commit: replay.fixCommit,
          fix_identified: replay.fixIdentified,
          time_to_resolution_ms: (replay.fix.start_time - firstStart) * 1000,
          fix_verification: replay.verification,
          updated_at: Math.max(cluster.updated_at, runEndSec((replay.regressedIn ?? replay.fix).id)),
        });
      }
    }

    // The diagnosed patch against its files at the commit of the latest diagnosis-verified fix: the code the cluster
    // last failed at, with the range's changes to those files.
    const verified = replay.landings.filter((landing) => landing.landedAs === 'diagnosis-verified').at(-1);
    const diagnosis = verified && FAILURE_DIAGNOSES.find((d) => d.cluster_id === cluster.id && d.scope === 'cluster');
    if (diagnosis) {
      const details = JSON.parse(diagnosis.details);
      const sources = new Map();
      for (const path of input.diagnosedFiles) {
        let content = SOURCE_FILES[path]?.join('\n');
        if (content == null) continue;
        for (const commit of [...verified.range].reverse()) {
          const change = commit.files.find((file) => samePath(file.filename, path) && file.patch);
          if (!change) continue;
          content = applyFilePatch(content, change.patch);
          if (content == null) throw new Error(`Cluster ${cluster.id}: ${commit.sha} does not apply to ${path}`);
        }
        sources.set(path, content);
      }
      const patch = details.suggestedFix?.patch;
      details.patchValidationAtFix = {
        ...validatePatch(patch, sources),
        inCode: patchInCode(patch, sources),
        runId: verified.run.id,
        commit: verified.run.commit_sha,
      };
      diagnosis.details = JSON.stringify(details);
    }

    // Incidental catch, raised once per cluster and kept up to date by each fix that raises it again. A flaky failure
    // that stopped with no fix identified raises none.
    for (const landing of replay.landings) {
      if (landing.accidental) continue;
      const diagnosedFiles = landing.landedAs === 'diagnosis-verified' ? input.diagnosedFiles : [];
      const causes = incidentalCatchCauses(landing.changedFiles ?? [], diagnosedFiles);
      if (causes.length === 0 || landing.caseIds.length === 0) continue;
      const tests = landing.caseIds.map((id) => casesById.get(id));
      const identities = tests.map((t) =>
        testIdentity({
          title: t.title,
          suitePath: t.suite_path,
          tags: t.tags ? JSON.parse(t.tags) : [],
          feature: t.feature,
          filePath: t.file_path,
        }),
      );
      if (causeNamedByTests(causes, identities)) continue;
      const at = runEndSec(landing.run.id) * 1000;
      const key = `cluster:${cluster.id}`;
      const gap = {
        project_id: cluster.project_id,
        kind: 'gap',
        detector: 'incidental-catch',
        class: 'fragile',
        key,
        title: `${causes[0]} is caught only incidentally`,
        evidence: [
          `Cause ${causes[0]} · caught by ${tests[0].title}, which is not about it — a targeted regression test would pin it.`,
        ],
        factors: { churn: 0.1, age: 0.1, escapeHistory: 0.1, priority: 0.1 },
        score: 0.045,
        failure_cluster_id: cluster.id,
        test_run_id: landing.run.id,
        status: 'open',
        created_at: at,
        updated_at: at,
      };
      const kept = SCENARIO_GAPS.find(
        (g) => g.project_id === gap.project_id && g.detector === gap.detector && g.key === key,
      );
      if (kept) Object.assign(kept, { ...gap, created_at: kept.created_at });
      else SCENARIO_GAPS.push(gap);
    }
  }
}

// ── Build numbers (rng-free) ────────────────────────────────────────────────
// Each Jenkins job counts its own builds: the runs of a job, a re-run among them, take its numbers in time order, the
// newest the job's latest build (`DEMO_JOB_LATEST_BUILDS`). A dispatch a build answered links that build's page.
{
  const byJob = new Map();
  for (const run of TEST_RUNS) {
    const job = run.metadata?.ci?.jobName;
    if (!job) continue;
    if (!(job in DEMO_JOB_LATEST_BUILDS)) throw new Error(`Jenkins job ${job} has no build counter`);
    byJob.set(job, [...(byJob.get(job) ?? []), run]);
  }
  for (const [job, runs] of byJob) {
    runs.sort((a, b) => a.start_time - b.start_time || a.id - b.id);
    runs.forEach((run, index) => {
      const buildNumber = String(DEMO_JOB_LATEST_BUILDS[job] - (runs.length - 1 - index));
      const ci = { ...run.metadata.ci, buildNumber };
      if (ci.buildUrl !== undefined) ci.buildUrl = `${jenkinsJobUrl(job)}${buildNumber}/`;
      run.metadata = { ...run.metadata, ci };
    });
  }
  for (const dispatch of CI_DISPATCHES) {
    if (dispatch.url !== null || dispatch.run_id == null) continue;
    dispatch.url = TEST_RUNS.find((run) => run.id === dispatch.run_id).metadata.ci.buildUrl;
  }
}

// ── Test management (the checkout project's Zephyr Scale binding and catalog) ─────────────────────
// The checkout project is bound to the demo's Zephyr Scale connection in dry run, and its catalog is the demo tool's
// cases (`shared/demo/demo-test-management.mjs`). Both are written in ms and rebased with the rest. Settings mirror
// `resolveTestManagementBinding({})`: a binding is nothing the demo sends.
const TEST_MANAGEMENT_BOUND_AT_MS = ts('2025-04-20T09:00:00') * 1000;
// The row the binding's foreign key needs. The demo lists its connections from memory and never reads this row; a dev
// database loaded from the seed shows it as a connection nobody has entered a token for.
const TEST_MANAGEMENT_CONNECTIONS = [
  {
    id: DEMO_TEST_MANAGEMENT_CONNECTION_ID,
    provider: DEMO_TEST_MANAGEMENT_CONNECTION.provider,
    name: DEMO_TEST_MANAGEMENT_CONNECTION.name,
    base_url: DEMO_TEST_MANAGEMENT_CONNECTION.baseUrl,
    config: DEMO_TEST_MANAGEMENT_CONNECTION.config,
    credentials: null,
    credential_id: DEMO_TEST_MANAGEMENT_CREDENTIAL.id,
    status: 'unverified',
    last_checked_at: null,
    last_error: null,
    managed_by: 'db',
    created_at: TEST_MANAGEMENT_BOUND_AT_MS,
    updated_at: TEST_MANAGEMENT_BOUND_AT_MS,
  },
];
const PROJECT_TEST_MANAGEMENT = [
  {
    project_id: 1,
    connection_id: DEMO_TEST_MANAGEMENT_CONNECTION_ID,
    enabled: 1,
    dry_run: 1,
    provider_project_key: DEMO_TEST_MANAGEMENT_PROJECT_KEY,
    key_sources: { tags: true, externalId: false },
    run_scope: { branches: [], defaultBranch: true, environments: [] },
    run_policy: { mode: 'per-run', nameTemplate: 'Automation · {branch} · {environment} · Piwi #{runId}' },
    statuses: { pass: 'Pass', fail: 'Fail', flaky: null, notExecuted: 'Not Executed' },
    options: { flakyAs: 'pass', skippedAs: null, includeError: false, includeComment: true },
    created_at: TEST_MANAGEMENT_BOUND_AT_MS,
    updated_at: TEST_MANAGEMENT_BOUND_AT_MS,
  },
];
const TEST_MANAGEMENT_READ_AT_MS = ANCHOR_SEC * 1000 - 3 * 60 * 60 * 1000; // read by the daily task, three hours before the newest run
const TEST_MANAGEMENT_CASES = DEMO_TEST_MANAGEMENT_CASES.map((c) => ({
  connection_id: DEMO_TEST_MANAGEMENT_CONNECTION_ID,
  project_key: DEMO_TEST_MANAGEMENT_PROJECT_KEY,
  key: c.key,
  provider_id: c.providerId,
  name: c.name,
  status_name: c.status,
  folder: c.folder,
  fetched_at: TEST_MANAGEMENT_READ_AT_MS,
}));
const TEST_MANAGEMENT_CATALOG_READS = [
  {
    connection_id: DEMO_TEST_MANAGEMENT_CONNECTION_ID,
    project_key: DEMO_TEST_MANAGEMENT_PROJECT_KEY,
    fetched_at: TEST_MANAGEMENT_READ_AT_MS,
  },
];

// The newest eligible runs of the checkout project carry the results sync the run page shows: the newest was a dry run,
// the one before it went to the tool and made a test run there, and the third's upload ended without an answer. A run is
// eligible on the default branch, whole, and ended as passed or failed. Each payload is what `buildSyncPayload` makes of
// the run's tests: the worst result of each key the catalog holds, the keys it does not hold listed apart.
const TEST_MANAGEMENT_KNOWN_KEYS = new Set(DEMO_TEST_MANAGEMENT_CASES.map((c) => c.key));
const TEST_MANAGEMENT_KEY_PATTERN = /^SHOP-T\d+$/;
function demoSyncPayload(run) {
  const rows = TEST_RUNS_CASES.filter((r) => r.test_run_id === run.id && r.status !== 'did-not-run');
  const worst = new Map();
  const unknown = new Set();
  let unmapped = 0;
  for (const row of rows) {
    const keys = JSON.parse(row.tags ?? '[]').filter((t) => TEST_MANAGEMENT_KEY_PATTERN.test(t));
    if (keys.length === 0) unmapped++;
    for (const key of keys) {
      if (!TEST_MANAGEMENT_KNOWN_KEYS.has(key)) {
        unknown.add(key);
        continue;
      }
      if (worst.get(key) !== 'failed') worst.set(key, row.status === 'failed' ? 'failed' : 'passed');
    }
  }
  const results = [...worst].map(([key, status]) => ({ key, status: status === 'failed' ? 'Fail' : 'Pass' }));
  const name = `Automation · ${run.branch} · ${run.environment} · Piwi #${run.id}`;
  return {
    runId: run.id,
    runUrl: null,
    providerProjectKey: DEMO_TEST_MANAGEMENT_PROJECT_KEY,
    startedAt: new Date(run.start_time * 1000).toISOString(),
    run: { name, description: `Piwi run #${run.id}, ${run.branch}, ${run.environment}` },
    results,
    unknownKeys: [...unknown],
    unknownKeyCount: unknown.size,
    unmappedCount: unmapped,
    tagsTruncated: 0,
    counts: {
      passed: results.filter((r) => r.status === 'Pass').length,
      failed: results.filter((r) => r.status === 'Fail').length,
      flaky: 0,
      notExecuted: 0,
    },
    dryRun: false,
  };
}
const SYNC_RUNS = TEST_RUNS.filter(
  (r) => r.project_id === 1 && r.branch === 'main' && r.is_full_run === 1 && ['passed', 'failed'].includes(r.status),
)
  .sort((a, b) => b.start_time - a.start_time)
  .slice(0, 3);
const INTEGRATION_ACTIONS = SYNC_RUNS.map((run, index) => {
  const payload = demoSyncPayload(run);
  const endedMs = run.start_time * 1000 + run.duration + 4000;
  const base = {
    connection_id: DEMO_TEST_MANAGEMENT_CONNECTION_ID,
    project_id: 1,
    kind: 'sync-results',
    entity_type: 'test_run',
    entity_id: run.id,
    dedupe_key: `sync-results:test_run:${run.id}:conn${DEMO_TEST_MANAGEMENT_CONNECTION_ID}`,
    attempts: 1,
    scheduled_for: null,
    requested_by: null,
    created_at: endedMs,
    finished_at: endedMs + 2000,
  };
  if (index === 0) {
    const { run: runFacts, results, unknownKeys, unknownKeyCount, unmappedCount, tagsTruncated, counts } = payload;
    const sent = { run: runFacts, results, unknownKeys, unknownKeyCount, unmappedCount, tagsTruncated, counts };
    return {
      ...base,
      status: 'done',
      error: null,
      payload: { ...payload, dryRun: true },
      result: { dryRun: true, payload: { ...sent, dryRun: true } },
    };
  }
  if (index === 1) {
    const runKey = `${DEMO_TEST_MANAGEMENT_PROJECT_KEY}-R${run.id}`;
    return {
      ...base,
      status: 'done',
      error: null,
      payload,
      result: {
        uploadStartedAt: endedMs + 500,
        runKey,
        runUrl: '',
        sent: payload.results.length,
      },
    };
  }
  return {
    ...base,
    status: 'failed',
    error: `Outcome unknown: check the test management tool for a test run named "${payload.run.name}", then use Sync again`,
    payload,
    result: { uploadStartedAt: endedMs + 500 },
  };
});
{
  const synced = INTEGRATION_ACTIONS.find((a) => a.status === 'done' && !a.result.dryRun);
  const payload = synced?.payload;
  if (synced) {
    ENTITY_LINKS.push({
      id: Math.max(...ENTITY_LINKS.map((l) => l.id)) + 1,
      test_run_id: synced.entity_id,
      test_runs_case_id: null,
      test_case_id: null,
      url: synced.result.runUrl,
      provider: 'zephyr-scale',
      key: synced.result.runKey,
      title: payload.run.name,
      status_text: null,
      status_color: null,
      metadata: null,
      unfurled_at: null,
      connection_id: DEMO_TEST_MANAGEMENT_CONNECTION_ID,
      external_id: null,
      origin: 'created',
      created_by: null,
      created_at: synced.finished_at,
      updated_at: synced.finished_at,
    });
  }
}

/** Mobile Safari's pull-to-refresh test, repeated on the laptop. */
const LAPTOP_REPEATS = 25;
// ── Runs on the developer's laptop (post-processing, rng-free) ────────────────
// Runs from the developer's laptop in Paris, each one file of a project's tests
// copied from their newest passes, with their requests. Runs are numbered by
// start time, so each starts a second after the demo's newest run and takes the
// last ids.
//
// - Mobile Safari's gestures file, with its flaky pull-to-refresh test, run 25
//   times from the desktop app (`--repeat-each 25`) on main against the app the
//   laptop serves: every repeat passes. The test's failures all ran on CI's
//   runner in UTC and most of its passes on the laptop, so the runner's time
//   zone becomes one of its suspects, and the Flakiness tab offers CI's `TZ` as
//   the project's run variable.
// - A UI Components file from the desktop app on its Local environment, whose
//   run variables set `TZ=UTC`: the runner reports UTC and names `TZ` among the
//   run's variables, so the run's environment says the time zone was set by run
//   variables.
// - An API Integration file the demo's administrator asked to run on their
//   machine (a requested run, theirs alone), against the environment of the
//   project's newest CI run: its runner ran in Europe/Paris, so its Changes tab offers
//   CI's `TZ` beside the time zone that moved.
//
// Each run gets its snapshots here; the runs added since read theirs below.
{
  /** The newest first-attempt pass of each test of `file`, in declaration order. */
  const passesOf = (projectId, file) =>
    TEST_CASES.filter((c) => c.project_id === projectId && caseById.get(c.id)?.file === file)
      .sort((a, b) => caseById.get(a.id).declLine - caseById.get(b.id).declLine)
      .map((testCase) => {
        const template = TEST_RUNS_CASES.filter(
          (row) =>
            row.test_case_id === testCase.id && row.status === 'passed' && row.retries === 0 && row.started_at !== null,
        ).sort((a, b) => b.started_at - a.started_at)[0];
        if (!template) throw new Error(`No passing execution of ${testCase.title} to copy onto the laptop`);
        return template;
      });

  /** The first file of a project whose tests all passed once, none of them its flaky one. */
  const quietFileOf = (projectId) => {
    const flaky = FLAKY_CASES[projectId]?.title;
    const files = [
      ...new Set(
        TEST_CASES.filter((c) => c.project_id === projectId)
          .map((c) => caseById.get(c.id)?.file)
          .filter(Boolean),
      ),
    ].sort();
    const file = files.find((f) =>
      TEST_CASES.filter((c) => c.project_id === projectId && caseById.get(c.id)?.file === f).every(
        (c) =>
          c.title !== flaky &&
          TEST_RUNS_CASES.some((row) => row.test_case_id === c.id && row.status === 'passed' && row.retries === 0),
      ),
    );
    if (!file) throw new Error(`Project ${projectId} has no file whose tests all passed`);
    return file;
  };

  /**
   * A run of `file` on the laptop: `repeats` times each test, on `workers` workers, with `runner` and its browsers in
   * `timeZone`. `environment` is the run's label; `localOrigin`, when given, the host its requests go to.
   */
  const laptopRun = ({
    projectId,
    file,
    repeats = 1,
    origin,
    environment,
    localOrigin = null,
    runner,
    timeZone,
    extra,
  }) => {
    const templates = passesOf(projectId, file);
    const newest = TEST_RUNS.filter(
      (r) => r.project_id === projectId && r.origin === 'ci' && r.branch === 'main',
    ).reduce((a, b) => (b.start_time > a.start_time ? b : a));
    const T = (Math.max(...TEST_RUNS.map((r) => r.start_time)) + 1) * 1000;
    const workers = 4;
    const gap = 120;
    const slot = Math.max(...templates.map((row) => row.duration)) + gap;
    const total = repeats * templates.length;
    const clockMs = Math.ceil(total / workers) * slot + 1_500;
    const durations = templates.map((row) => row.duration);
    const toLocal = (text, runId) => {
      const ciOrigin = RUN_BASE_URLS.get(runId);
      return typeof text === 'string' && ciOrigin && localOrigin ? text.split(ciOrigin).join(localOrigin) : text;
    };
    /** A step with every URL in it on the local host. */
    const relocated = (step, runId) => JSON.parse(toLocal(JSON.stringify(step), runId));
    const id = Math.max(...TEST_RUNS.map((r) => r.id)) + 1;
    let executionId = Math.max(...TEST_RUNS_CASES.map((c) => c.id));
    const startTime = Math.floor(T / 1000);
    const baseUrl = localOrigin ?? RUN_BASE_URLS.get(newest.id) ?? null;
    if (baseUrl) RUN_BASE_URLS.set(id, baseUrl);
    const run = {
      id,
      project_id: projectId,
      status: 'passed',
      start_time: startTime,
      duration: clockMs,
      total_tests: total,
      passed_tests: total,
      failed_tests: 0,
      skipped_tests: 0,
      did_not_run_tests: 0,
      flaky_tests: 0,
      avg_test_duration: Math.round(durations.reduce((sum, d) => sum + d, 0) / durations.length),
      p90_test_duration: Math.max(...durations),
      environment,
      branch: 'main',
      label: null,
      metadata: {
        piwiOrigin: { kind: origin },
        scm: { ...newest.metadata?.scm, branch: 'main' },
        htmlReport: demoHtmlReport(
          templates.map((row) => row.browser),
          baseUrl,
        ),
      },
      origin,
      reporter_id: DEMO_DEVELOPER.id,
      commit_sha: newest.commit_sha,
      stream_token: null,
      instance_id: null,
      playwright_version: DEMO_PLAYWRIGHT_VERSION,
      reporter_version: DEMO_PIWI_VERSION,
      is_full_run: 0,
      filter_details: JSON.stringify({ files: [file] }),
      kept_at: null,
      kept_by: null,
      keep_source: null,
      keep_reason: null,
      created_at: startTime,
      updated_at: startTime + Math.ceil(clockMs / 1000),
      ...extra,
    };
    TEST_RUNS.push(run);
    const rows = [];
    for (let index = 0; index < total; index++) {
      const template = templates[index % templates.length];
      const startedAt = T + 800 + Math.floor(index / workers) * slot;
      const shift = startedAt - template.started_at;
      executionId += 1;
      const row = {
        ...template,
        id: executionId,
        test_run_id: id,
        status: 'passed',
        error: null,
        failure_cluster_id: null,
        retries: 0,
        repeat_each_index: Math.floor(index / templates.length),
        attempts: JSON.stringify([{ retry: 0, status: 'passed', duration: template.duration, startedAt }]),
        is_new_regression: 0,
        is_new_flaky: 0,
        steps: (template.steps ?? []).map((step) => ({
          ...relocated(step, template.test_run_id),
          startTime: step.startTime + shift,
        })),
        step_events: (template.step_events ?? []).map((event) => ({
          ...relocated(event, template.test_run_id),
          startedAt: event.startedAt + shift,
        })),
        locator_pages_payload_id: null,
        web_vitals: null,
        page_state: null,
        ai_usage: null,
        console_logs: null,
        dialogs: null,
        aria_snapshot: null,
        aria_snapshot_json: null,
        aria_snapshot_payload_id: null,
        evidence_sources: null,
        code_reach_payload_id: null,
        coverage_payload_id: null,
        page_inventory_payload_id: null,
        resources: null,
        worker_index: index % workers,
        shard_index: null,
        started_at: startedAt,
        did_not_run_reason: null,
        blocked_by: null,
        created_at: startedAt,
      };
      TEST_RUNS_CASES.push(row);
      rows.push(row);
      for (const request of NETWORK_REQUESTS.filter((r) => r.test_runs_case_id === template.id)) {
        NETWORK_REQUESTS.push({
          ...request,
          id: nrId++,
          test_runs_case_id: executionId,
          test_run_id: id,
          url: toLocal(request.url, template.test_run_id),
          normalized_url: seedNormalizeUrl(toLocal(request.url, template.test_run_id)),
          start_time: request.start_time + shift,
          server_logs: request.server_logs?.map((log) => ({ ...log, timestamp: log.timestamp + shift })) ?? null,
        });
      }
    }
    pushRunSnapshot(run, runner);
    const projects = new Map(rows.map((row) => [row.browser?.projectName ?? 'chromium', row.browser]));
    for (const [project, browser] of [...projects.entries()].sort((x, y) => x[0].localeCompare(y[0]))) {
      pushRunSnapshot(
        run,
        demoBrowser({
          project,
          browserName: browser?.browserName ?? null,
          colorScheme: browser?.colorScheme ?? 'light',
          timeZone,
          headless: false,
        }),
      );
    }
    return run;
  };

  laptopRun({
    projectId: 4,
    file: 'tests/mobile/gestures.spec.ts',
    repeats: LAPTOP_REPEATS,
    origin: 'desktop',
    environment: 'development',
    localOrigin: projectOrigin(4, 'development'),
    runner: demoDeveloperMachine(),
    timeZone: 'Europe/Paris',
  });
  laptopRun({
    projectId: 3,
    file: quietFileOf(3),
    origin: 'desktop',
    environment: 'development',
    localOrigin: projectOrigin(3, 'development'),
    runner: {
      ...demoDeveloperMachine(),
      timeZone: LOCAL_TIME_ZONE.value,
      utcOffsetMinutes: 0,
      tzVariable: LOCAL_TIME_ZONE.value,
      runVariableNames: [LOCAL_TIME_ZONE.name],
    },
    timeZone: LOCAL_TIME_ZONE.value,
  });
  const apiNewest = TEST_RUNS.filter((r) => r.project_id === 2 && r.origin === 'ci' && r.branch === 'main').reduce(
    (a, b) => (b.start_time > a.start_time ? b : a),
  );
  const requested = laptopRun({
    projectId: 2,
    file: quietFileOf(2),
    origin: 'request',
    environment: apiNewest.environment,
    runner: demoDeveloperMachine(),
    timeZone: 'Europe/Paris',
    extra: { requester_id: DEFAULT_DEMO_USER.id, reporter_id: null },
  });
  requested.metadata = {
    ...requested.metadata,
    piwiOrigin: { kind: 'request', ref: 'demo-run-request-1' },
    piwiRunRef: 'demo-run-request-1',
  };
}

// ── Snapshots of the runs added since (rng-free) ────────────────────────────
// Where each run added after the snapshot pass executed: an editor's or the
// desktop app's run on the developer's laptop, its browser headed; a CI re-run where the run it re-ran
// did; any other CI run on a CI runner, with its project's newest browsers.
{
  const browsersOf = (rows, options) => {
    const projects = new Map();
    for (const row of rows) if (row.browser?.projectName) projects.set(row.browser.projectName, row.browser);
    return [...projects.entries()]
      .sort((x, y) => x[0].localeCompare(y[0]))
      .map(([project, browser]) =>
        demoBrowser({
          ...options,
          project,
          browserName: browser.browserName ?? null,
          colorScheme: browser.colorScheme ?? 'light',
        }),
      );
  };
  // A CI re-run names the dispatch that started it; the dispatch names the run it re-ran.
  const dispatchSource = new Map(CI_DISPATCHES.map((dispatch) => [dispatch.id, dispatch.source_run_id]));
  for (const run of TEST_RUNS) {
    if (SNAPSHOTS_BY_RUN.has(run.id)) continue;
    const rows = TEST_RUNS_CASES.filter((row) => row.test_run_id === run.id);
    if (run.origin === 'editor' || run.origin === 'desktop') {
      pushRunSnapshot(run, demoDeveloperMachine());
      for (const snapshot of browsersOf(rows, { timeZone: 'Europe/Paris', headless: false }))
        pushRunSnapshot(run, snapshot);
      continue;
    }
    const rerunOf = run.origin === 'ci-rerun' ? dispatchSource.get(run.metadata?.piwiOrigin?.ref) : undefined;
    if (rerunOf !== undefined && SNAPSHOTS_BY_RUN.has(rerunOf)) {
      for (const snapshot of SNAPSHOTS_BY_RUN.get(rerunOf)) pushRunSnapshot(run, snapshot);
      continue;
    }
    const newest = TEST_RUNS.filter(
      (r) =>
        r.project_id === run.project_id &&
        r.origin === 'ci' &&
        r.start_time <= run.start_time &&
        SNAPSHOTS_BY_RUN.has(r.id),
    ).reduce((a, b) => (!a || b.start_time > a.start_time ? b : a), null);
    pushRunSnapshot(run, demoCiRunner());
    const projects = rows.length
      ? browsersOf(rows)
      : (SNAPSHOTS_BY_RUN.get(newest?.id) ?? []).filter((s) => s.kind === 'browser');
    for (const snapshot of projects) pushRunSnapshot(run, snapshot);
  }
}

// ── Each run's environment (rng-free) ──────────────────────────────────────
// The environment each run's label resolves to, as ingest stores it with the run.
for (const run of TEST_RUNS) run.environment_id = seedEnvironmentId(run.project_id, run.environment);

// ── What else names an environment (rng-free) ──────────────────────────────
// Markers, URL patterns and CI actions keep their label as written and the environment it resolves to, as the routes
// and the server's automatic markers store them.
for (const row of [
  ...MARKERS,
  ...RELEASE_MARKERS,
  ...EARLIER_RELEASES,
  ...INCIDENT_MARKERS,
  ...ENVIRONMENT_MARKERS,
  ...PROJECT_URL_PATTERNS,
]) {
  row.environment_id = seedEnvironmentId(row.project_id, row.environment);
}
for (const project of PROJECTS) {
  for (const action of project.ci_rerun?.actions ?? []) {
    if (action.environment) action.environmentId = seedEnvironmentId(project.id, action.environment);
  }
}

// ── Deploys of each project's CI environment (rng-free) ──────────────────
// Each project's CI environment (`PROJECT_CONFIGS`, Staging or Integration) is deployed: unless the project declines
// markers, its deploy pipeline posts a deploy marker with the commit it deployed, half an hour before the first run
// there that tested it, so each run reads its deployed commit from the latest one, and the Changes tab, the failure
// pages, the pass reuse forecast and the environment's activity name its deploys. The pipeline deploys a commit that
// ships code; a `test:` or `chore:` commit changes nothing deployed, so its runs test the deploy before it. A pull
// request's commits are not deployed there.
const DEPLOY_MARKERS = [];
for (const [projectId, cfg] of Object.entries(PROJECT_CONFIGS)) {
  // A project that declines markers posts none.
  if (PROJECTS.find((p) => p.id === Number(projectId)).capabilities?.markers === 'declined') continue;
  const environmentId = seedEnvironmentId(Number(projectId), cfg.environment);
  const name = cfg.environment[0].toUpperCase() + cfg.environment.slice(1);
  const runs = TEST_RUNS.filter(
    (run) => run.project_id === Number(projectId) && run.environment_id === environmentId,
  ).sort((a, b) => a.start_time - b.start_time || a.id - b.id);
  let deployed = null;
  let count = 0;
  for (const run of runs) {
    const meta = typeof run.metadata === 'string' ? JSON.parse(run.metadata) : run.metadata;
    const commit = meta?.scm?.commit ?? null;
    if (!commit || commit === deployed || meta.scm.prNumber) continue;
    const message = SCM_REPOS[projectId]?.commits.find((c) => c.sha === commit)?.message ?? '';
    if (!shipsCode(message)) continue;
    deployed = commit;
    const at = run.start_time - 1800;
    DEPLOY_MARKERS.push({
      project_id: Number(projectId),
      occurred_at: at,
      label: `${name} deploy ${++count}`,
      description: 'Posted by the deploy pipeline.',
      category: 'deploy',
      environment: cfg.environment,
      environment_id: environmentId,
      commit: commit.toLowerCase(),
      source: 'manual',
      run_id: null,
      created_at: at,
      updated_at: at,
    });
  }
}
// The release pipeline deploys a tagged version to Production 20 minutes after the tag, before its smoke run there.
for (const smoke of TEST_RUNS.filter((run) => RUN_EVENTS.get(run.id)?.kind === 'smoke')) {
  const release = TEST_RUNS.filter(
    (run) =>
      run.project_id === smoke.project_id && RUN_EVENTS.get(run.id)?.release && run.start_time < smoke.start_time,
  ).sort((a, b) => b.start_time - a.start_time)[0];
  const meta = typeof smoke.metadata === 'string' ? JSON.parse(smoke.metadata) : smoke.metadata;
  const at = release.start_time + 1200;
  DEPLOY_MARKERS.push({
    project_id: smoke.project_id,
    occurred_at: at,
    label: `Production deploy ${RUN_EVENTS.get(release.id).release}`,
    description: 'Posted by the release pipeline.',
    category: 'deploy',
    environment: 'production',
    environment_id: seedEnvironmentId(smoke.project_id, 'production'),
    commit: meta?.scm?.commit?.toLowerCase() ?? null,
    source: 'manual',
    run_id: null,
    created_at: at,
    updated_at: at,
  });
}

// ── A run's average and 90th percentile test durations (post-processing) ────
// Computed from its executions with the server's own function, as a run's end stores them, once no later step
// changes an execution.
{
  const durationsByRun = new Map();
  for (const row of TEST_RUNS_CASES) {
    const durations = durationsByRun.get(row.test_run_id);
    if (durations) durations.push(row.duration);
    else durationsByRun.set(row.test_run_id, [row.duration]);
  }
  for (const run of TEST_RUNS) {
    const stats = durationStats(durationsByRun.get(run.id) ?? []);
    run.avg_test_duration = stats?.avg ?? null;
    run.p90_test_duration = stats?.p90 ?? null;
    run.p95_test_duration = stats?.p95 ?? null;
  }
}

// ── Archived daily rollups (own clock) ──────────────────────────────────────
// The seed stores 14 days of runs, as an instance whose retention keeps 14 days does. The runs of the days before,
// back to the project's first run (`PROJECT_FIRST_DAY`), were deleted by that retention, which added their numbers to
// the archived rows of `analytics_daily_rollups` (`archiveRunsIntoRollups`), so the trends and the period comparisons
// read up to 90 days. One full-run CI cell per project
// and day, on the project's environment and default branch, at the project's cadence: its nightly run, and on a
// working day its push runs. The failures thin out further back, before the stories that fail now began; each is
// typed in `analytics_daily_error_types` as the stories' clusters are, mostly assertions, then timeouts.
const ANALYTICS_DAILY_ROLLUPS = [];
const ANALYTICS_DAILY_ERROR_TYPES = [];
{
  const newestDay = NEWEST_DAY_MS;
  const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
  for (const project of DEMO_PROJECTS) {
    const cfg = PROJECT_CONFIGS[project.id];
    const clock = mulberry32(0xa2c4 + project.id);
    const ciRuns = TEST_RUNS.filter((run) => run.project_id === project.id && run.origin === 'ci');
    // A run counts each test once in each Playwright project it runs, as the stored full runs do.
    const newestFull = ciRuns.filter((run) => run.is_full_run === 1).sort((a, b) => b.start_time - a.start_time)[0];
    const tests = newestFull.total_tests;
    const projectsPerRun = Math.max(1, Math.round(tests / caseIdsByProject[project.id].length));
    const executions = TEST_RUNS_CASES.filter((row) => ciRuns.some((run) => run.id === row.test_run_id));
    const waitPerRun = mean(
      ciRuns.map((run) =>
        executions.filter((row) => row.test_run_id === run.id).reduce((sum, row) => sum + (row.wasted_time_ms ?? 0), 0),
      ),
    );
    const failedMs =
      mean(executions.filter((row) => row.status === 'failed').map((row) => row.duration)) || cfg.baseAvg;
    // The stored full runs' numbers, which the archived days' runs had too.
    const fullRuns = ciRuns.filter((run) => run.is_full_run === 1);
    const runMs = mean(fullRuns.map((run) => run.duration));
    const p90Ms = mean(fullRuns.map((run) => run.p90_test_duration));
    const p95Ms = mean(fullRuns.map((run) => run.p95_test_duration));
    const jitter = (value, spread) => Math.round(value * (1 + (clock() - 0.5) * spread));
    for (let day = HISTORY_DAYS; day <= PROJECT_FIRST_DAY[project.id]; day++) {
      const dayStartMs = newestDay - day * 86_400_000;
      const weekday = new Date(dayStartMs).getUTCDay();
      const workingDay = weekday >= 1 && weekday <= 5;
      const runs = 1 + (workingDay ? cfg.pushes.filter((chance) => clock() < chance).length : 0);
      // A run failed one test in five runs a month ago, one in ten before.
      const failChance = day < 45 ? 0.2 : 0.1;
      const row = { ...emptyArchivedRollup(), runs, total_tests: runs * tests, max_total_tests: tests };
      const errorTypes = new Map();
      for (let r = 0; r < runs; r++) {
        // A failing test fails in each project the run runs it in.
        const failed = clock() < failChance ? (1 + (clock() < 0.3 ? 1 : 0)) * projectsPerRun : 0;
        const flaky = clock() < cfg.flakyRate ? 1 : 0;
        row.passed_runs += failed ? 0 : 1;
        row.failed_runs += failed ? 1 : 0;
        row.failed_tests += failed;
        row.passed_tests += tests - failed;
        row.flaky_tests += flaky;
        row.duration_ms += jitter(runMs, 0.2);
        row.p90_test_duration_sum_ms += jitter(p90Ms, 0.15);
        row.wait_ms += jitter(waitPerRun, 0.4);
        row.failed_exec_ms += failed * jitter(failedMs, 0.3);
        row.new_regressions += failed && clock() < 0.25 ? projectsPerRun : 0;
        row.new_flaky += flaky && clock() < 0.2 ? 1 : 0;
        row.p95_test_duration_sum_ms += jitter(p95Ms, 0.15);
        // A failed or flaky test ran its retries.
        row.retry_ms += (failed + flaky) * jitter(failedMs, 0.3);
        for (let f = 0; f < failed / projectsPerRun; f++) {
          const type = clock() < 0.7 ? 'assertion' : 'timeout';
          errorTypes.set(type, (errorTypes.get(type) ?? 0) + projectsPerRun);
          if (type === 'timeout') row.timed_out_tests += projectsPerRun;
        }
      }
      row.duration_runs = runs;
      row.test_duration_runs = runs;
      row.p95_runs = runs;
      row.detail_runs = runs;
      // Archived by the nightly sweep the day the runs left the 14 days.
      const computedAt = Math.floor((dayStartMs + HISTORY_DAYS * 86_400_000 + 2 * 3_600_000) / 1000);
      const cell = {
        project_id: project.id,
        day: new Date(dayStartMs).toISOString().slice(0, 10),
        environment: cfg.environment,
        branch: 'main',
        full_run: 1,
        origin: 'ci',
      };
      ANALYTICS_DAILY_ROLLUPS.push({
        id: ANALYTICS_DAILY_ROLLUPS.length + 1,
        ...cell,
        part: 'archived',
        ...row,
        computed_at: computedAt,
      });
      for (const [errorType, failures] of [...errorTypes].sort(([a], [b]) => a.localeCompare(b))) {
        ANALYTICS_DAILY_ERROR_TYPES.push({
          id: ANALYTICS_DAILY_ERROR_TYPES.length + 1,
          ...cell,
          error_type: errorType,
          part: 'archived',
          failures,
          computed_at: computedAt,
        });
      }
    }
  }
}

/** The numbers of an archived rollup row before its runs are added. */
function emptyArchivedRollup() {
  return {
    runs: 0,
    passed_runs: 0,
    failed_runs: 0,
    total_tests: 0,
    passed_tests: 0,
    failed_tests: 0,
    skipped_tests: 0,
    did_not_run_tests: 0,
    flaky_tests: 0,
    max_total_tests: 0,
    duration_ms: 0,
    duration_runs: 0,
    p90_test_duration_sum_ms: 0,
    test_duration_runs: 0,
    wait_ms: 0,
    failed_exec_ms: 0,
    new_regressions: 0,
    new_flaky: 0,
    p95_test_duration_sum_ms: 0,
    p95_runs: 0,
    fixme_tests: 0,
    expected_fail_tests: 0,
    timed_out_tests: 0,
    retry_ms: 0,
    incident_runs: 0,
    run_error_runs: 0,
    detail_runs: 0,
  };
}

// ── Regression signals of the runs added since (rng-free) ───────────────────
signalRegressions(TEST_RUNS.filter((run) => !SIGNALED_RUN_IDS.has(run.id)));

// ── Worker processes (rng-free) ────────────────────────────────────────────
// Playwright runs each project's tests in worker processes of their own, and
// discards a worker once a test in it fails: a lane (`parallel_index`) runs one
// project's worker, a fresh one after each failure (the retry of a failed test
// included), then the next project's. Each execution's `worker_index` names its
// process, numbered in each run and shard as the processes started, and a suite
// hook names the process that ran it, one whose tests were then stopped included.
{
  const lanesOf = new Map();
  const add = (scope, lane, project, member) => {
    let lanes = lanesOf.get(scope);
    if (!lanes) lanesOf.set(scope, (lanes = new Map()));
    const key = `${lane}\x00${project}`;
    if (!lanes.has(key)) lanes.set(key, { lane, members: [] });
    lanes.get(key).members.push(member);
  };
  for (const row of TEST_RUNS_CASES) {
    if (row.worker_index == null) continue;
    const scope = `${row.test_run_id}|${row.shard_index ?? ''}`;
    add(scope, row.parallel_index, row.browser_name ?? '', { row, start: row.started_at ?? Infinity });
  }
  for (const run of TEST_RUNS) {
    if (!Array.isArray(run.setup_steps)) continue;
    run.setup_steps = run.setup_steps.map(({ projectName, ...step }) => {
      const key = `${step.workerIndex}\x00${projectName ?? ''}`;
      const scope =
        [...lanesOf.keys()].find((s) => s.startsWith(`${run.id}|`) && lanesOf.get(s).has(key)) ?? `${run.id}|`;
      const shown = { ...step };
      add(scope, step.workerIndex, projectName ?? '', { hook: shown, start: step.startedAt });
      return shown;
    });
  }
  const failed = (row) => row.status === 'failed' || row.status === 'timedOut' || row.status === 'timedout';
  for (const lanes of lanesOf.values()) {
    const processes = [];
    for (const { lane, members } of lanes.values()) {
      members.sort((a, b) => a.start - b.start || (a.hook ? -1 : 1));
      let current = null;
      let ended = true;
      for (const member of members) {
        // A retry runs in a fresh worker: the failed attempt ended the one before.
        if (ended || (member.row && member.row.retries > 0 && current.members.some((m) => m.row))) {
          current = { lane, start: member.start, members: [] };
          processes.push(current);
        }
        current.members.push(member);
        ended = Boolean(member.row && failed(member.row));
      }
    }
    processes.sort((a, b) => a.start - b.start || a.lane - b.lane);
    processes.forEach((process, index) => {
      for (const member of process.members) {
        if (member.hook) member.hook.workerIndex = index;
        else member.row.worker_index = index;
      }
    });
  }
}

// ── Global setup and teardown (rng-free) ───────────────────────────────────
// The CI runs of the checkout and web dashboard suites seed a database before their tests and drop it after them. The
// checkout suite's seeding takes twice as long since a few days ago: the performance trend's setup line shows it,
// where the run's own duration, which starts at the tests, does not.
{
  const SLOWER_DAYS = 5;
  const rowsByRun = Map.groupBy(
    TEST_RUNS_CASES.filter((row) => row.started_at !== null),
    (row) => row.test_run_id,
  );
  const newest = Math.max(...TEST_RUNS.map((run) => run.start_time));
  for (const run of TEST_RUNS) {
    const rows = rowsByRun.get(run.id);
    if (![1, WEB_DASHBOARD_PROJECT_ID].includes(run.project_id) || run.origin !== 'ci' || !run.duration || !rows)
      continue;
    const clock = partRng(run.id, 0x5e70);
    const slower = run.project_id === 1 && run.start_time > newest - SLOWER_DAYS * 86_400;
    const startMs = run.start_time * 1000;
    const phases = [];
    for (const [shardIndex, own] of Map.groupBy(rows, (row) => row.shard_index ?? null)) {
      const testsEndMs = Math.max(...own.map((row) => row.started_at + (row.duration ?? 0)));
      const setupMs = Math.round((slower ? 11_500 : 5200) + clock() * 900);
      const teardownMs = Math.min(startMs + run.duration - testsEndMs, 400 + Math.round(clock() * 300));
      phases.push(
        ...demoRunPhases({
          startMs,
          setupMs,
          testsEndMs,
          endMs: testsEndMs + teardownMs,
          testsFailed: finalAttemptsOf(own).some((row) => ['failed', 'timedout'].includes(row.status)),
          shardIndex,
        }),
      );
    }
    const { setup, teardown } = runPhaseDurations(phases);
    run.setup_steps = [...phases, ...(run.setup_steps ?? [])].sort((a, b) => a.startedAt - b.startedAt);
    run.setup_duration = setup;
    run.teardown_duration = teardown;
  }
}

// ── Ids in time order (rng-free) ───────────────────────────────────────────
// A database numbers runs and executions in the order they arrive. The passes above hand out ids from each project's
// newest run back, so the ids are renumbered here, after every other pass: runs by start time, executions by their
// run's new id, then in the order they were created. `insert` writes every column that names one through these maps:
// the columns whose foreign key points at `test_runs` or `test_runs_cases`, the run columns that carry no key, and the
// payloads below. `PIWI_DEMO_SEED_ID_OFFSET` starts the new ids past that offset (runs) and twice it (executions), so a
// check can tell a renumbered id from one a column kept.
const ID_OFFSET = Number(process.env.PIWI_DEMO_SEED_ID_OFFSET ?? 0);
const RUN_IDS = new Map(
  [...TEST_RUNS]
    .sort((a, b) => a.start_time - b.start_time || a.id - b.id)
    .map((run, i) => [run.id, ID_OFFSET + i + 1]),
);
const EXECUTION_IDS = new Map(
  [...TEST_RUNS_CASES]
    .sort((a, b) => RUN_IDS.get(a.test_run_id) - RUN_IDS.get(b.test_run_id) || a.id - b.id)
    .map((row, i) => [row.id, 2 * ID_OFFSET + i + 1]),
);

/** Per table, the columns that hold a run id and those that hold an execution id. */
const ID_COLUMNS = (() => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  const columns = new Map();
  const add = (table, column, kind) => {
    if (!columns.has(table)) columns.set(table, { run: new Set(), execution: new Set() });
    columns.get(table)[kind].add(column);
  };
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => row.name);
  for (const table of tables) {
    for (const key of db.prepare(`PRAGMA foreign_key_list("${table}")`).all()) {
      if (key.table === 'test_runs') add(table, key.from, 'run');
      if (key.table === 'test_runs_cases') add(table, key.from, 'execution');
    }
    // A run column with no key (a cluster's first and last runs, a finding's): every `*run_id` but a CI provider's.
    for (const column of db.prepare(`PRAGMA table_info("${table}")`).all()) {
      if (/(^|_)run_id$/.test(column.name) && column.name !== 'provider_run_id') add(table, column.name, 'run');
    }
  }
  db.close();
  add('test_runs', 'id', 'run');
  add('test_runs', 'continued_in_id', 'run');
  add('test_runs_cases', 'id', 'execution');
  return columns;
})();

const newRunId = (id) => (id == null ? id : (RUN_IDS.get(id) ?? fail(`run ${id}`)));
const newExecutionId = (id) => (id == null ? id : (EXECUTION_IDS.get(id) ?? fail(`execution ${id}`)));
function fail(what) {
  throw new Error(`Renumbering ids: no ${what} in the seed`);
}

/** JSON keys a payload or metadata column stores a run id or an execution id under; 0 stands for no run. */
const RUN_ID_KEY_RE = /("(?:runId|baselineRunId|firstRunId|failingRunId|escapedRunId)"\s*:\s*)(\d+)/g;
const EXECUTION_ID_KEY_RE = /("(?:baselineTestRunsCaseId|executionId)"\s*:\s*)(\d+)/g;
/** A run named in prose ("run #12", "Piwi #12"), in an action's dedupe key, and a report stored under its run's folder. */
const RUN_ID_PROSE_RE = /(\b(?:run|Piwi) #|:test_run:)(\d+)/g;
const REPORT_PATH_RE = /^(reports\/\d+\/)(\d+)\//;

function withIdsInText(text) {
  return text
    .replace(RUN_ID_KEY_RE, (_, key, id) => key + (id === '0' ? id : newRunId(Number(id))))
    .replace(EXECUTION_ID_KEY_RE, (_, key, id) => key + newExecutionId(Number(id)))
    .replace(RUN_ID_PROSE_RE, (_, words, id) => words + newRunId(Number(id)))
    .replace(REPORT_PATH_RE, (_, folder, id) => `${folder}${newRunId(Number(id))}/`);
}

function withTimeOrderedIds(table, row) {
  const columns = ID_COLUMNS.get(table);
  const out = { ...row };
  for (const column of columns?.run ?? []) if (column in out) out[column] = newRunId(out[column]);
  for (const column of columns?.execution ?? []) if (column in out) out[column] = newExecutionId(out[column]);
  // The two columns that name one without a foreign key: an action's run, and the executions a result reuses.
  if (table === 'integration_actions' && out.entity_type === 'test_run') out.entity_id = newRunId(out.entity_id);
  if (table === 'reused_results') out.source_execution_ids = out.source_execution_ids.map(newExecutionId);
  // An outcome's dedupe key ends with its run.
  if (table === 'handback_outcomes' && out.run_id != null)
    out.dedupe_key = out.dedupe_key.replace(/\|\d+$/, `|${out.run_id}`);
  for (const [column, value] of Object.entries(out)) {
    // An object is written as its JSON (`q`), so it is mapped as that text.
    if (typeof value === 'string') out[column] = withIdsInText(value);
    else if (value && typeof value === 'object') out[column] = withIdsInText(JSON.stringify(value));
  }
  return out;
}

/** A heal action as stored: its branch names its run by the run's number in time order. */
const DEFAULT_HEAL_BRANCH_PREFIX = DEFAULT_AUTO_HEAL.branchPrefix;
function healActionRow({ signature, ...action }) {
  const branch = healBranchName(DEFAULT_HEAL_BRANCH_PREFIX, newRunId(action.run_id), signature);
  return { ...action, payload: { ...action.payload, branch }, result: { ...action.result, branch } };
}

// ── Assemble SQL ───────────────────────────────────────────────────────────
const lines = [
  '-- Piwi Dashboard demo seed',
  '-- Generated by scripts/generate-demo-seed.mjs',
  `-- Generated at: ${new Date().toISOString()}`,
  '',
  'PRAGMA journal_mode = WAL;',
  '',
  SCHEMA,
  '',
  'BEGIN TRANSACTION;',
  '',
  '-- Tags',
  insert('tags', TAGS),
  '',
  '-- Projects',
  insert('projects', PROJECTS),
  '',
  '-- Users (demo identities for the "act as" switcher)',
  insert('users', USERS),
  '',
  '-- Groups and role bindings (who holds which project role)',
  insert('groups', GROUPS),
  insert('group_members', GROUP_MEMBERS),
  insert('role_bindings', ROLE_BINDINGS),
  '',
  '-- The desktop app the identity the demo opens as connected (Connected apps)',
  insert('api_keys', CONNECTED_APP_KEYS),
  insert('run_targets', RUN_TARGETS),
  '',
  '-- Credentials (Settings → Credentials) and their log',
  insert('credentials', CREDENTIALS),
  insert('credential_projects', CREDENTIAL_PROJECTS),
  insert('credential_user_tokens', CREDENTIAL_USER_TOKENS),
  insert('credential_uses', CREDENTIAL_USES),
  '',
  '-- The audit log',
  insert('audit_events', AUDIT_EVENTS),
  '',
  '-- Starred projects (of the identity the demo opens as)',
  insert('project_stars', PROJECT_STARS),
  insert('notification_channels', NOTIFICATION_CHANNELS),
  insert('subscriptions', SUBSCRIPTIONS),
  '',
  '-- App settings (the `ai` key marks the demo provider as configured)',
  insert('app_settings', APP_SETTINGS),
  '',
  '-- Project-tag associations',
  insert('project_tags', PROJECT_TAGS),
  '',
  '-- Project environments (referenced by test_runs)',
  insert('environments', PROJECT_ENVIRONMENTS),
  '',
  '-- Default environments (the environment a project reads when none is picked), once the environments exist',
  ...DEFAULT_ENVIRONMENTS.map(
    ({ projectId, environmentId }) =>
      `UPDATE projects SET default_environment_id = ${environmentId} WHERE id = ${projectId};`,
  ),
  '',
  "-- Test management: the checkout project's Zephyr Scale binding and the catalog of its project",
  insert('integration_connections', TEST_MANAGEMENT_CONNECTIONS),
  insert('project_test_management', PROJECT_TEST_MANAGEMENT),
  insert('test_management_cases', TEST_MANAGEMENT_CASES),
  insert('test_management_catalog_reads', TEST_MANAGEMENT_CATALOG_READS),
  insert('integration_actions', INTEGRATION_ACTIONS),
  '',
  '-- Project URL patterns (browser extension)',
  insert('project_url_patterns', PROJECT_URL_PATTERNS),
  '',
  '-- Bug reports (Piwi Picker)',
  insert('bug_reports', BUG_REPORTS),
  insert('bug_reproductions', BUG_REPRODUCTIONS),
  '',
  '-- Timeline markers',
  insert('markers', MARKERS),
  '',
  '-- Test suites',
  insert('test_suites', TEST_SUITES),
  '',
  '-- Test cases',
  insert('test_cases', TEST_CASES),
  '',
  '-- Test runs',
  insert('test_runs', TEST_RUNS),
  '',
  '-- Release markers linked to a run (they keep that run forever)',
  insert('markers', RELEASE_MARKERS),
  insert('markers', EARLIER_RELEASES),
  insert(
    'markers',
    INCIDENT_MARKERS.map((m, i) => ({
      id: MARKERS.length + RELEASE_MARKERS.length + EARLIER_RELEASES.length + i + 1,
      ...m,
    })),
  ),
  insert(
    'markers',
    ENVIRONMENT_MARKERS.map((m, i) => ({
      id: MARKERS.length + RELEASE_MARKERS.length + EARLIER_RELEASES.length + INCIDENT_MARKERS.length + i + 1,
      ...m,
    })),
  ),
  insert('markers', DEPLOY_MARKERS),
  '',
  '-- Test selections',
  insert('test_selections', SELECTIONS),
  '',
  '-- Saved dashboards',
  insert('analytics_dashboards', SAVED_DASHBOARDS),
  '',
  '-- Files (reports)',
  insert('files', REPORTS),
  '',
  '-- Failure clusters',
  insert('failure_clusters', FAILURE_CLUSTERS),
  '',
  '-- CI dispatches (reference failure_clusters)',
  insert('ci_dispatches', CI_DISPATCHES),
  '',
  '-- Demo AI diagnoses',
  insert('failure_diagnoses', FAILURE_DIAGNOSES),
  '',
  '-- Demo merge suggestions (reference failure_clusters)',
  insert('cluster_merge_suggestions', MERGE_SUGGESTIONS),
  '',
  '-- Diagnosis version history (references failure_diagnoses + failure_clusters)',
  insert('failure_diagnosis_versions', FAILURE_DIAGNOSIS_VERSIONS),
  '',
  '-- Hand-back outcomes (references projects)',
  insert('handback_outcomes', HANDBACK_OUTCOMES),
  insert('gate_evaluations', GATE_EVALUATIONS),
  insert('pr_feedback_posts', PR_FEEDBACK_POSTS),
  insert('heal_actions', HEAL_ACTIONS.map(healActionRow)),
  insert('share_links', SHARE_LINKS),
  '',
  '-- Content-addressed case payloads (referenced by test_runs_cases, so must come first)',
  insert('case_payloads', CASE_PAYLOADS),
  '',
  '-- Coverage fragments (the files an execution coverage payload names)',
  insert('coverage_fragments', COVERAGE_FRAGMENTS),
  '',
  '-- Test run cases',
  insert('test_runs_cases', TEST_RUNS_CASES),
  '',
  '-- Reused results of a pass reuse plan (reference test_runs and test_cases)',
  insert('reused_results', REUSED_RESULTS),
  '',
  '-- Files (screenshot/trace/video attachments — reference test_runs_cases, so must come after)',
  insert('files', ATTACHMENTS),
  '',
  '-- Entity links (may reference test_runs_cases, so must come after)',
  insert('entity_links', ENTITY_LINKS),
  '',
  '-- Network requests (child table, references test_runs_cases)',
  insert('network_requests', NETWORK_REQUESTS),
  '',
  '-- Quarantined tests (references test_cases)',
  insert('quarantined_tests', QUARANTINED_TESTS),
  '',
  '-- Locator healing snapshots (references test_cases)',
  insert('locator_snapshots', LOCATOR_SNAPSHOTS),
  '',
  '-- Code reach (references test_cases and test_runs)',
  insert('code_reach', CODE_REACH),
  '',
  '-- Test and run coverage (reference test_cases, coverage_fragments and test_runs)',
  insert('test_coverage', TEST_COVERAGE),
  insert('run_coverage', RUN_COVERAGE),
  insert('coverage_executable', [...COVERAGE_VERSIONS.values()]),
  insert('coverage_reports', COVERAGE_REPORTS),
  insert('coverage_daily', COVERAGE_DAILY),
  insert('analytics_daily_rollups', ANALYTICS_DAILY_ROLLUPS),
  insert('analytics_daily_error_types', ANALYTICS_DAILY_ERROR_TYPES),
  insert('coverage_report_files', COVERAGE_REPORT_FILES),
  '',
  '-- Probe ledger (Test Map, checked axis)',
  insert('probes', PROBES),
  '',
  '-- Flake-lab experiments and their arms (references test_cases)',
  insert('flake_experiments', FLAKE_EXPERIMENTS),
  insert('flake_arms', FLAKE_ARMS),
  insert('test_run_resource_reports', TEST_RUN_RESOURCE_REPORTS),
  insert('test_run_environment_snapshots', TEST_RUN_ENVIRONMENT_SNAPSHOTS),
  insert('resource_findings', RESOURCE_FINDINGS),
  insert('resource_occurrences', RESOURCE_OCCURRENCES),
  '',
  '-- Function catalog (page-object methods and helpers the suite owns)',
  insert('test_functions', TEST_FUNCTIONS),
  '',
  '-- Feature graph nodes (Test Map)',
  insert('graph_nodes', GRAPH_NODES),
  '',
  '-- Feature graph edges (references nothing by FK; endpoints are typed keys)',
  insert('graph_edges', GRAPH_EDGES),
  '',
  '-- Scenario gaps (references test_cases; test_run_id is not an FK)',
  insert('scenario_gaps', SCENARIO_GAPS),
  '',
  '-- An assistant conversation of the default persona',
  insert('assistant_conversations', ASSISTANT_CONVERSATIONS),
  insert('assistant_messages', ASSISTANT_MESSAGES),
  '',
  ...REBASE_SQL,
  '',
  'COMMIT;',
];

// Compute the hash from all lines *excluding* the timestamp comment so that
// identical data produces the same hash even across regenerations.  Without
// this, the "New demo data" staleness indicator always appears because every
// `app:seed:demo` run changes the timestamp comment.
const hashLines = lines.filter((l) => !l.startsWith('-- Generated at:'));
const content = hashLines.join('\n');
const hash = createHash('sha256').update(content, 'utf-8').digest('hex');

const versionInfo = { hash, generatedAt: new Date().toISOString() };
const VERSION_OUTPUT = join(OUTPUT_DIR, 'seed.version.json');

mkdirSync(OUTPUT_DIR, { recursive: true });
writeFileSync(OUTPUT, content, 'utf-8');
writeFileSync(VERSION_OUTPUT, JSON.stringify(versionInfo, null, 2) + '\n', 'utf-8');

console.log(`✅  Demo seed written to ${OUTPUT}`);
console.log(`✅  Version file written to ${VERSION_OUTPUT}`);
console.log(`   Hash       : ${hash}`);
console.log(`   Projects   : ${PROJECTS.length}`);
console.log(`   Environments: ${PROJECT_ENVIRONMENTS.length}`);
console.log(`   Users      : ${USERS.length}`);
console.log(`   Groups     : ${GROUPS.length}`);
console.log(`   Bindings   : ${ROLE_BINDINGS.length}`);
console.log(`   Tags       : ${TAGS.length}`);
console.log(`   Suites     : ${TEST_SUITES.length}`);
console.log(`   TestCases  : ${TEST_CASES.length}`);
console.log(`   TestRuns   : ${TEST_RUNS.length}`);
console.log(`   TRC rows   : ${TEST_RUNS_CASES.length}`);
console.log(`   NR rows    : ${NETWORK_REQUESTS.length}`);
console.log(`   Reports    : ${REPORTS.length}`);
console.log(`   Attachments: ${ATTACHMENTS.length}`);
console.log(`   Clusters   : ${FAILURE_CLUSTERS.length}`);
console.log(`   Diagnoses  : ${FAILURE_DIAGNOSES.length}`);
console.log(`   DiagVersions: ${FAILURE_DIAGNOSIS_VERSIONS.length}`);
console.log(`   Links      : ${ENTITY_LINKS.length}`);
console.log(`   LocatorSnap: ${LOCATOR_SNAPSHOTS.length}`);
console.log(`   CodeReach  : ${CODE_REACH.length}`);
console.log(`   CovFrags   : ${COVERAGE_FRAGMENTS.length}`);
console.log(`   TestCov    : ${TEST_COVERAGE.length}`);
console.log(`   RunCov     : ${RUN_COVERAGE.length}`);
console.log(`   CovVersions: ${COVERAGE_VERSIONS.size}`);
console.log(`   CovReports : ${COVERAGE_REPORTS.length} (${COVERAGE_REPORT_FILES.length} files)`);

/**
 * Demo run simulator.
 *
 * Replays the exact streaming protocol a Piwi reporter speaks during a live
 * Playwright run (setup → begin → events → finish) against the in-browser
 * demo API, so visitors can watch a run arrive in real time: initialization
 * status, live test results across parallel workers, failure clustering,
 * flaky retries, performance data, and the final summary. Each worker also
 * tells a view of it the call its test is in and the pages Inspect shows, as a
 * live run's worker does, with no image: the demo runs no browser
 * (`live-calls.ts`, published over `run-events.ts`).
 *
 * Scenarios target the seeded `e2e-checkout` project so history-based
 * features (test case history, timing vs average, regression context,
 * recurring failure clusters) light up with the pre-seeded data.
 *
 * All calls go through `$fetch`, whose base URL puts them in the service
 * worker's scope — the same path a real reporter's HTTP calls take through the
 * real server.
 */

import {
  DEMO_PROJECTS,
  storyByClusterId,
  buildTestSource,
  buildSourceFrames,
  buildWebAssertionError,
  authoredFailureSteps,
  authoredBeforeEachMs,
  storyEvidenceTimes,
  FAILURE_TEARDOWN_MS,
  incidentNavigationError,
  incidentUrl,
  INCIDENT_HOST,
  buildStrictModeError,
  SCM_REPOS,
} from '#shared/demo/failure-stories.mjs';
import {
  CHECKOUT_FLAKY_ERROR,
  EXPIRED_CARD_TEST,
  checkoutSkipAnnotations,
  projectOrigin,
  testModelPages,
  testModelRequests,
  testModelStepIndex,
  testModelSteps,
  testModelUsualMs,
} from '#shared/demo/demo-test-models.mjs';
import { DEMO_JOB_LATEST_BUILDS, jenkinsJobUrl, shipsCode } from '#shared/demo/demo-ci.mjs';
import { demoExternalId, demoLocks, demoTags, demoTestMeta, buildAiUsage } from '#shared/demo/demo-test-meta.mjs';
import { demoExecutionResources, demoResourceReport } from '#shared/demo/demo-resources.mjs';
import { demoHtmlReport } from '#shared/demo/demo-run-projects.mjs';
import { demoRunPhases } from '#shared/demo/demo-run-phases.mjs';
import { isFlakyResult } from '#shared/status-classify';
import { parseLocation } from '#shared/parse-location';
import type {
  LiveCallLog,
  LiveControlCommand,
  LiveTestOutcome,
  LiveViewerMessage,
  LiveWorkerId,
} from '@piwitests/core/live-view';
import type { TestRunDetails } from '~~/types/api';
import { simulatorInstanceId } from './simulator-instance';
import { demoBrowser, demoCiRunner } from '#shared/demo/demo-environments.mjs';
import {
  DEMO_NEXT_PLAYWRIGHT_VERSION,
  DEMO_PIWI_VERSION,
  DEMO_PLAYWRIGHT_VERSION,
} from '#shared/demo/demo-versions.mjs';
import { publishDemoLiveMessage, subscribeDemoEvents } from './run-events';
import { demoWatchShows } from './live-watch';
import {
  DEMO_NO_PAGES,
  demoCallId,
  demoCallLog,
  demoSnapshotNotice,
  demoTestHasPages,
  type DemoTracePhase,
} from './live-calls';

/** Project from the demo seed (scripts/generate-demo-seed.mjs) */
const DEMO_PROJECT_NAME = 'e2e-checkout';

/**
 * Id of {@link DEMO_PROJECT_NAME} in the demo seed — the project every scenario
 * targets. Used to gate the simulator on the acting demo user's project access
 * (affectations). Must match the `e2e-checkout` row id in
 * scripts/generate-demo-seed.mjs.
 */
export const DEMO_PROJECT_ID = 1;

// ── Simulated data types ───────────────────────────────────────────────────

interface SimStep {
  title: string;
  duration: number;
  category: string;
  /** Ms from the test start, on a test whose times are relative to its attempt. */
  at?: number;
  /** Playwright 1.63 step target (rendered locator or URL), carried separately. */
  subtitle?: string;
  /** Playwright 1.63 curated per-step arguments. */
  params?: Record<string, string | number | boolean>;
  /** Project-relative `file:line:col` of the call. */
  location?: string;
  /** The step the test failed on, with the first line of its error. */
  failed?: boolean;
  error?: { message: string };
}

interface SimAttempt {
  /** A skipped test has one attempt, which runs nothing: its result is posted without a worker, as the seed stores it. */
  status: 'passed' | 'failed' | 'skipped';
  /** Overrides the test duration for this attempt (e.g. a timeout) */
  duration?: number;
  /**
   * How long the attempt waits on its last live step, within its duration: the simulator posts a heartbeat with the
   * virtual time every `HANG_TICK_MS` meanwhile, so the demo checks it for a stuck test (`app/demo/api/stuck-tests.ts`).
   */
  hangMs?: number;
  /**
   * How long the attempt stands stopped at a breakpoint on its last live step, within its duration, in a run outside CI:
   * the simulator tells the stop and its end as that run's reporter does (`test-stopped`, `test-resumed`), its
   * heartbeat telling the time meanwhile, so the stuck check leaves it be.
   */
  stopMs?: number;
  /**
   * How long at most the attempt's failure is held for the people who may control the run, in wall-clock ms, in a CI
   * run, while a view of the page shows its worker in full: the simulator posts the held stop and its end as a CI worker
   * does (`POST /api/test-runs/:id/live-view`), and the hold ends sooner on **Let it go** or as the view leaves it.
   */
  heldMs?: number;
  error?: string;
  consoleLogs?: Array<Record<string, unknown>>;
  dialogs?: Array<Record<string, unknown>>;
  ariaSnapshot?: string;
  testAnnotations?: Array<{ type: string; description?: string }> | null;
  testSource?: string | null;
  testSourceFrames?: Array<{ file: string; line: number; snippet: string }> | null;
  /** What the attempt wrote to stdout and stderr, as the reporter keeps it. */
  stdout?: string | null;
  stderr?: string | null;
}

interface SimTest {
  /** Spec file the test lives in (source of the deterministic tags/AI usage). */
  file: string;
  title: string;
  location: string;
  duration: number;
  /** Executed in order; the last attempt is the final result */
  attempts: SimAttempt[];
  steps: SimStep[];
  stepEvents?: Array<Record<string, unknown>> | null;
  slowestStep: string | null;
  slowestStepDuration: number | null;
  wastedTimeMs?: number | null;
  networkRequests: Array<Record<string, unknown>>;
  webVitals: Record<string, unknown> | null;
  pageState?: Record<string, unknown> | null;
  /** The host the test ran against: its environment's. */
  origin: string;
  /** The index of the model step the test failed at: its locator calls stop there. */
  modelStop?: number;
  browser?: Record<string, unknown> | null;
  tags?: string[];
  locks?: string[];
  testMeta?: {
    owner?: string | null;
    priority?: string | null;
    feature?: string | null;
    issues?: string[];
  } | null;
  externalId?: string | null;
  suitePath?: string[];
  suiteConfig?: Array<{ mode: string; annotations: Array<{ type: string; description?: string }> }>;
  /**
   * The step (`at`), console, dialog and request times are ms from the
   * attempt's start, stamped onto it when the attempt runs: a story test
   * places its evidence where its story puts it in the execution.
   */
  relativeTimes?: boolean;
}

/** The groups of the simulator's menu, in its order: each scenario names the one it is listed under. */
export const DEMO_SCENARIO_GROUPS = [
  { id: 'results', label: 'Results' },
  { id: 'causes', label: 'Why tests fail or stop' },
  { id: 'speed', label: 'Speed and resources' },
  { id: 'setups', label: 'Run setups' },
] as const;

export type DemoScenarioGroupId = (typeof DEMO_SCENARIO_GROUPS)[number]['id'];

/**
 * The run page tabs a scenario can open its run on: ones the page lists while the run streams. Resources is listed only
 * once the finish stored the run's report, so a scenario links to it from its result instead.
 */
export type DemoScenarioTab = 'timeline';

export interface DemoScenario {
  id: string;
  label: string;
  description: string;
  icon: string;
  /** The group the simulator's menu lists it under. */
  group: DemoScenarioGroupId;
  /** The run page tab the simulator opens the run on, when the scenario is about one: the Tests tab otherwise. */
  tab?: DemoScenarioTab;
  /**
   * What the finished run shows, for the toast that says it finished: one sentence, and the page that shows it when
   * that is not the run page the visitor is on.
   */
  result?: { text: string; link?: { label: string; to: (runId: number) => string | Promise<string> } };
  /** Time compression: virtual milliseconds elapse `speed`× faster on the wall clock */
  speed: number;
  workers: number;
  environment: string;
  /** Optional display label for the simulated test run */
  runLabel?: string;
  /** Interrupt the run after this many completed tests */
  stopAfter?: number;
  /** Playwright's `maxFailures`: the run stops once this many tests failed, as its failure budget. */
  maxFailures?: number;
  /** Enable sharding — tests are split across `shardCount` parallel shards */
  shardCount?: number;
  /** Overrides `DEMO_PLAYWRIGHT_VERSION`, the seed's version, reported to setup/begin/finish. */
  playwrightVersion?: string;
  /**
   * Send what each test cost and the run's resource report, as a reporter
   * with the capture fixtures does; `leaky` is a suite whose login fixture
   * leaves a browser context open in every test, `clean` one that closes
   * what it opens.
   */
  resources?: 'leaky' | 'clean';
  /** The `use.baseURL` of the run's Playwright projects, as the HTML report metadata carries it. */
  baseURL?: string;
  /**
   * Its CI workers can pause their test for the people who may control the run, as a reporter that says it can pause
   * does: a **Pause** the demo takes stops a worker's test before its next call, until **Resume**, **End the test**,
   * `DEMO_HOLD_MS`, or the view leaving it.
   */
  pausable?: boolean;
  /** The run's metadata; the simulation adds the Playwright projects its tests run (`htmlReport`). */
  metadata: () => Record<string, unknown>;
  /** The run's tests, in `environment`: the scenario's own, whose host they run against (`scenarioOrigin`). */
  tests: (environment: string) => SimTest[];
}

// ── Builders ───────────────────────────────────────────────────────────────

/** Random variation of ±pct around a base value */
function vary(base: number, pct = 0.15): number {
  return Math.round(base * (1 + (Math.random() * 2 - 1) * pct));
}

/** The seeded e2e-checkout project — same source the seed generator reads. */
const CHECKOUT_PROJECT = DEMO_PROJECTS.find((p) => p.id === DEMO_PROJECT_ID)!;

/** The origin the checkout project's main runs test. */
const CHECKOUT_ORIGIN = CHECKOUT_PROJECT.baseUrl!;

/** The host a scenario's environment serves the checkout on, which its tests run against. */
export function scenarioOrigin(scenario: Pick<DemoScenario, 'environment'>): string {
  return projectOrigin(DEMO_PROJECT_ID, scenario.environment) ?? CHECKOUT_ORIGIN;
}

/** Tests of the seeded e2e-checkout project — file/title/declaration line from the single source of truth. */
const CHECKOUT_TESTS: Array<{ file: string; title: string; duration: number; declLine: number; declColumn: number }> =
  CHECKOUT_PROJECT.cases.map((c) => ({
    file: c.file,
    title: c.title,
    duration: testModelUsualMs(DEMO_PROJECT_ID, c.title),
    declLine: c.declLine,
    declColumn: c.declColumn,
  }));

/** Suite map — derived from the same DEMO_PROJECTS suites the seed generator reads. */
const SUITE_MAP: Record<
  string,
  {
    suitePath: string[];
    suiteConfig: Array<{ mode: string; annotations: Array<{ type: string; description?: string }> }>;
  }
> = Object.fromEntries(
  Object.entries(CHECKOUT_PROJECT.suites).map(([file, def]) => [
    file,
    { suitePath: def.suitePath, suiteConfig: [{ mode: def.mode, annotations: def.annotations }] },
  ]),
);

/** The browser profile the seeded runs of the checkout project report for one of its Playwright projects. */
function seededBrowser(projectName: string): Record<string, unknown> {
  return { ...CHECKOUT_PROJECT.browsers.find((b) => b.projectName === projectName)! };
}

/**
 * Browser configs for multi-browser scenarios: the seeded runs' own profiles, so a simulated execution's environment
 * differs from their passes only where its scenario changes it, and a WebKit profile shaped like them.
 */
const BROWSER_CONFIGS: Record<string, Record<string, unknown>> = {
  chromium: seededBrowser('Chromium'),
  firefox: seededBrowser('Firefox'),
  webkit: { ...seededBrowser('Chromium'), projectName: 'WebKit', browserName: 'webkit' },
};

/**
 * The seeded checkout-Pay-timeout cluster (see FAILURE_STORIES in
 * shared/demo/failure-stories.mjs) and the renamed-email-label cluster. Reusing
 * their exact error text — not a hand-copied approximation — means the
 * simulated failure fingerprints identically to the seeded one and joins the
 * same cluster (bumping its occurrence history) instead of splitting into a
 * lookalike duplicate.
 */
const CLUSTER1_STORY = storyByClusterId(1)!;
const CLUSTER2_STORY = storyByClusterId(2)!;

/** The step of a checkout test's model whose target is `subtitle`: the last one with `last`. */
function modelStep(title: string, subtitle: string, { last = false } = {}) {
  const steps = testModelSteps(DEMO_PROJECT_ID, title, CHECKOUT_ORIGIN)!;
  const step = last ? steps.findLast((s) => s.subtitle === subtitle) : steps.find((s) => s.subtitle === subtitle);
  if (!step?.location) throw new Error(`demo simulator: no step on ${subtitle} in "${title}"`);
  return step;
}

/** A step's call site as an error's stack frame. */
function frameOf(location: string): { file: string; line: number; column: number } {
  const [file, line, column] = location.split(':');
  return { file: file!, line: Number(line), column: Number(column) };
}

const EXPIRED_CARD_TITLE = EXPIRED_CARD_TEST;
const EXPIRED_CARD_MESSAGE = "getByText('Your card has expired')";

/**
 * A new environment-sensitive error, built with the same reporter-faithful error builder the seed fixtures use, at the
 * expired-card test's last assertion: under the dark color scheme the message renders hidden. No seeded story has it,
 * so it opens a cluster of its own.
 */
const ENV_DRIFT_ERROR = buildWebAssertionError({
  matcher: 'expect(locator).toBeVisible()',
  locator: EXPIRED_CARD_MESSAGE,
  expected: 'visible',
  received: 'hidden',
  timeoutMs: 5000,
  callLog: [
    'Expect "toBeVisible" with timeout 5000ms',
    `waiting for ${EXPIRED_CARD_MESSAGE}`,
    '9 × locator resolved to <p role="alert" class="card-error">Your card has expired</p>',
  ],
  frames: [frameOf(modelStep(EXPIRED_CARD_TITLE, EXPIRED_CARD_MESSAGE).location!)],
});

const APPLE_PAY_TITLE = 'should complete checkout with Apple Pay';
const APPLE_PAY_BUTTON = "getByRole('button', { name: 'Apple Pay' })";

/**
 * A new error signature, which forms a brand-new failure cluster (shown as "New"): the Apple Pay button the test
 * clicks shows twice on the reworked checkout page, as an express button and as a payment method.
 */
const NEW_STRICT_MODE_ERROR = buildStrictModeError({
  action: 'locator.click',
  selector: APPLE_PAY_BUTTON,
  elements: [
    `<button class="express-pay apple-pay">Apple Pay</button> aka getByRole('button', { name: 'Apple Pay' }).first()`,
    `<button class="payment-method apple-pay">Apple Pay</button> aka getByRole('button', { name: 'Apple Pay' }).nth(1)`,
  ],
  callLog: [`waiting for ${APPLE_PAY_BUTTON}`],
  frames: [frameOf(modelStep(APPLE_PAY_TITLE, APPLE_PAY_BUTTON).location!)],
});

const CART_TOTAL_TITLE = 'should display cart total correctly';
const DISCOUNT_TITLE = 'should apply discount code';

/** A flaky assertion error: the cart total read before the price recalculation settles. */
const FLAKY_ASSERTION_ERROR =
  'Error: expect(locator).toHaveText(expected) failed\n\n' +
  "Locator:  getByTestId('cart-total')\n" +
  'Expected: "$59.98"\n' +
  'Received: "$0.00"\n' +
  'Timeout:  5000ms\n' +
  `    at ${modelStep(CART_TOTAL_TITLE, "getByTestId('cart-total')").location}`;

const STRICT_MODE_ARIA_SNAPSHOT =
  '- heading "Checkout" [level=1]\n' +
  '- textbox "Email address"\n' +
  '- group "Express checkout":\n' +
  '  - button "Apple Pay"\n' +
  '- group "Payment method":\n' +
  '  - button "Apple Pay"\n' +
  '  - button "Continue with PayPal"';

/**
 * A checkout test's steps, from its model (the steps its spec runs, in the Playwright 1.63 step shape the seeded runs
 * have): each takes its weight's share of `duration`, an action three times its share with `slowActions`. With `stop`,
 * the index of the step the test failed at, only the steps up to it.
 */
function buildSteps(
  title: string,
  duration: number,
  origin: string,
  { slowActions = false, stop = -1 } = {},
): SimStep[] {
  const model = testModelSteps(DEMO_PROJECT_ID, title, origin)!;
  const weightOf = (step: { weight: number; category: string }) =>
    step.weight * (slowActions && step.category === 'action' ? 3 : 1);
  const total = model.reduce((sum, step) => sum + weightOf(step), 0);
  return model
    .filter((_, i) => stop < 0 || i <= stop)
    .map((step) => ({
      title: step.title,
      subtitle: step.subtitle,
      category: step.category,
      params: step.params,
      location: step.location,
      duration: Math.round((duration * weightOf(step)) / total),
    }));
}

/**
 * The page each of a test's locator calls ran on, as the capture fixtures send it (`locatorPages`), from its model.
 * With `stop`, the index of the step the test failed at, only the calls up to it.
 */
function buildLocatorPages(title: string, origin: string, stop = -1): Array<Record<string, unknown>> {
  return testModelSteps(DEMO_PROJECT_ID, title, origin)!
    .filter((step, i) => (stop < 0 || i <= stop) && step.location && step.page && step.params?.locator)
    .map((step) => ({
      location: step.location,
      locator: step.params!.locator,
      origin,
      page: step.page,
      arrival: !!step.arrival,
    }));
}

/** What the checkout API logs while it answers the cart, as the backend logs capture reads it. */
const SERVER_LOGS_OK = [
  { timestamp: Date.now() - 5000, level: 'info', category: 'http', message: 'GET /api/cart — 200 OK (70ms)' },
  { timestamp: Date.now() - 4000, level: 'debug', category: 'cache', message: 'Cart cache HIT for session abc123' },
];

/**
 * The requests a checkout test makes, from its model, each a little faster or slower than usual, an API call six
 * times slower with `slow`. With `stop`, the index of the step the test failed at, only those it reached.
 */
function buildNetworkRequests(
  title: string,
  origin: string,
  { slow = false, stop = -1 } = {},
): Array<Record<string, unknown>> {
  return withStartTimes(
    testModelRequests(DEMO_PROJECT_ID, title, origin, stop)!.map(({ step: _step, ...request }) => ({
      ...request,
      duration: vary(request.duration * (slow && request.resourceType === 'fetch' ? 6 : 1)),
      ...(request.url.endsWith('/api/cart') ? { serverLogs: SERVER_LOGS_OK } : {}),
    })),
  );
}

/**
 * Stamp sequential start times onto simulated requests from `from`, the way the
 * fixtures record `request.timing().startTime`: each one starts shortly after
 * the previous one finished. A request's backend log entries keep their spacing
 * and the first one sits mid-request, so the backend lane lines up with it.
 */
function withStartTimes(
  requests: Array<Record<string, unknown>>,
  from: number = Date.now(),
): Array<Record<string, unknown>> {
  let startTime = from;
  return requests.map((req) => {
    const duration = Number(req.duration ?? 0);
    const logs = req.serverLogs as Array<{ timestamp: number }> | undefined;
    const first = logs?.length ? Math.min(...logs.map((l) => l.timestamp)) : 0;
    const at = startTime + Math.round(duration / 2);
    const stamped = {
      ...req,
      startTime,
      ...(logs?.length ? { serverLogs: logs.map((l) => ({ ...l, timestamp: at + (l.timestamp - first) })) } : {}),
    };
    startTime += duration + vary(40);
    return stamped;
  });
}

/**
 * A relative-times test's steps, console entries, dialogs and requests (with
 * their backend log entries) stamped onto its attempt, which started at
 * `startedAt` (epoch ms).
 */
function stampAttemptTimes(test: SimTest, a: SimAttempt, startedAt: number) {
  const at = (ms: unknown) => startedAt + Number(ms ?? 0);
  return {
    steps: test.steps.map(({ at: offset, ...step }) => ({ ...step, startTime: at(offset) })),
    consoleLogs: a.consoleLogs?.map((entry) => ({ ...entry, timestamp: at(entry.timestamp) })),
    dialogs: a.dialogs?.map((dialog) => ({ ...dialog, closedAt: at(dialog.closedAt) })),
    networkRequests: test.networkRequests.map((req) => ({
      ...req,
      startTime: at(req.startTime),
      ...(Array.isArray(req.serverLogs)
        ? {
            serverLogs: (req.serverLogs as Array<Record<string, unknown>>).map((log) => ({
              ...log,
              timestamp: at(log.timestamp),
            })),
          }
        : {}),
    })),
  };
}

/** The web vitals of a checkout test's first page, from its model; 2.4 times slower with `slow`. */
function buildWebVitals(title: string, origin: string, slow = false): Record<string, unknown> {
  const factor = slow ? 2.4 : 1;
  return {
    navigation: {
      url: `${origin}${testModelPages(DEMO_PROJECT_ID, title)![0]}`,
      ttfb: vary(110 * factor),
      domInteractive: vary(820 * factor),
      domContentLoaded: vary(1150 * factor),
      loadComplete: vary(1750 * factor),
    },
    paint: {
      firstPaint: vary(680 * factor),
      firstContentfulPaint: vary(890 * factor),
    },
    vitals: {
      lcp: vary(1450 * factor),
      cls: Math.round((slow ? 0.18 : 0.04) * (0.8 + Math.random() * 0.4) * 10000) / 10000,
      inp: vary(140 * factor),
    },
  };
}

/**
 * The state of the last page a checkout test opens, from its model. With `stop`, the index of the step the test failed
 * at, the last page it reached.
 */
function buildPageState(title: string, origin: string, stop = -1): Record<string, unknown> {
  const page = testModelPages(DEMO_PROJECT_ID, title, stop)!.at(-1)!;
  const domain = `.${new URL(origin).hostname}`;
  return {
    url: `${origin}${page}`,
    hash: null,
    historyState: page.startsWith('/checkout') ? '{"step":"payment"}' : null,
    localStorage: [
      { key: 'cart', length: 182 },
      { key: 'theme', length: 5 },
    ],
    sessionStorage: [{ key: 'checkout-session', length: 36 }],
    cookies: [
      {
        name: 'sid',
        domain,
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
      },
      { name: 'ab_variant', domain, path: '/', httpOnly: false, secure: true },
    ],
  };
}

/**
 * Stamp timestamps onto a story's themed console evidence, each entry
 * `offsets[i]` ms after the test started. A real browser console never echoes
 * the Playwright/Node assertion text back at itself, so — like the seed
 * generator — this only ever surfaces what the story declares as plausible
 * page console output, never a copy of `error`.
 */
function themedConsoleLogs(
  entries: Array<{ type: string; text: string; location: string | null }> | undefined,
  startedAt: number,
  offsets: number[],
): Array<Record<string, unknown>> | undefined {
  if (!entries?.length) return undefined;
  return entries.map((e, i) => ({
    type: e.type,
    text: e.text,
    location: e.location,
    timestamp: startedAt + (offsets[i] ?? 0),
  }));
}

interface BaseTestOptions {
  /** The environment the tests run in, whose host they run against. */
  environment: string;
  durationFactor?: number;
  slowNetwork?: boolean;
  slowSteps?: boolean;
  waitHeavy?: boolean;
  /** The PayPal checkout test stands stopped at a breakpoint `BREAKPOINT_STOP_MS`, then goes on and passes. */
  breakpoint?: boolean;
}

/** How long the breakpoint scenario's PayPal test stands stopped: past the stuck threshold of its seeded passes. */
const BREAKPOINT_STOP_MS = 5 * 60_000;

/** How long the held CI failure scenario holds its failing test, in wall-clock ms, unless it is let go first. */
export const DEMO_HOLD_MS = 90_000;

/** How long the stuck scenario's PayPal test waits: past the stuck threshold of its seeded passes. */
const STUCK_HANG_MS = 6 * 60_000;
/** The title of the test the stuck scenario holds. */
const STUCK_TEST_TITLE = 'should complete checkout with PayPal';
/** How often, in virtual time, a hanging attempt posts its heartbeat, and its worker its call log. */
const HANG_TICK_MS = 10_000;

/** The Playwright category a live step carries, as the reporter streams it: `expect` for an assertion, else `pw:api`. */
function liveCategory(step: SimStep): string {
  return step.category === 'assertion' ? 'expect' : 'pw:api';
}

/** The `Before Hooks` section: the context and page fixtures, then a `beforeEach` hook. */
function beforeHooksEvent(
  offset: number,
  contextDur: number,
  pageDur: number,
  beforeEachDur: number,
): Record<string, unknown> {
  return {
    title: 'Before Hooks',
    category: 'hook',
    startedAt: offset,
    duration: contextDur + pageDur + beforeEachDur,
    status: 'passed',
    location: null,
    hooks: [
      { title: 'Fixture "context"', category: 'fixture', duration: contextDur },
      { title: 'Fixture "page"', category: 'fixture', duration: pageDur },
      { title: 'beforeEach hook', category: 'hook', duration: beforeEachDur },
    ],
  };
}

/** The `After Hooks` section: an `afterEach` hook, then the page fixture's teardown. */
function afterHooksEvent(offset: number, duration: number): Record<string, unknown> {
  const afterEachDur = Math.round(duration * 0.6);
  return {
    title: 'After Hooks',
    category: 'hook',
    startedAt: offset,
    duration,
    status: 'passed',
    location: null,
    hooks: [
      { title: 'afterEach hook', category: 'hook', duration: afterEachDur },
      { title: 'Fixture "page"', category: 'fixture', duration: duration - afterEachDur },
    ],
  };
}

/**
 * Builds a realistic set of fine-grained step events for a test: before/after
 * hooks, fixture setup, framework-injected waits, and a single deliberate
 * waitForTimeout sleep that shows up as wasted time.
 *
 * startedAt values are stored as ms offsets from 0 (i.e. relative to the
 * test's own startedAt). workerLoop remaps them to absolute epoch ms before
 * posting, so events from different tests never pile up on the same spot.
 */
function buildStepEvents(testDuration: number): Array<Record<string, unknown>> {
  let offset = 0;
  const events: Array<Record<string, unknown>> = [];

  const beforeHookDur = vary(130, 0.2);
  const contextDur = vary(75, 0.2);
  const pageDur = vary(55, 0.2);
  events.push(beforeHooksEvent(offset, contextDur, pageDur, beforeHookDur));
  offset += contextDur + pageDur + beforeHookDur;

  // Framework-injected navigation wait — not wasted
  const loadStateDur = vary(420, 0.25);
  events.push({
    title: 'Wait for load state',
    category: 'wait',
    startedAt: offset,
    duration: loadStateDur,
    status: 'passed',
    location: null,
  });
  offset += loadStateDur;

  // Explicit sleep added by the test author — counts as wasted
  const timeoutDur = vary(500, 0.2);
  events.push({
    title: 'Wait for timeout',
    category: 'wait',
    startedAt: offset,
    duration: timeoutDur,
    status: 'wasted',
    location: 'tests/checkout/checkout.spec.ts:34:5',
  });
  offset += timeoutDur;

  // Wait for selector — framework-injected, not wasted
  const selectorDur = vary(Math.round(testDuration * 0.08), 0.25);
  events.push({
    title: 'Wait for selector',
    category: 'wait',
    startedAt: offset,
    duration: selectorDur,
    status: 'passed',
    location: null,
  });
  offset += selectorDur;

  const afterHookDur = vary(90, 0.2);
  events.push(afterHooksEvent(Math.max(offset, testDuration - afterHookDur), afterHookDur));

  return events;
}

/**
 * Builds step events for a wait-heavy test: three explicit `waitForTimeout`
 * sleeps interspersed with framework waits, producing a noticeable wasted-time
 * total without overcrowding the timeline. startedAt values are 0-based
 * offsets remapped to absolute epoch ms in workerLoop.
 */
function buildWaitHeavyStepEvents(testDuration: number, file: string, line: number): Array<Record<string, unknown>> {
  let offset = 0;
  const events: Array<Record<string, unknown>> = [];

  const beforeHookDur = vary(140, 0.2);
  const contextDur = vary(80, 0.2);
  const pageDur = vary(60, 0.2);
  events.push(beforeHooksEvent(offset, contextDur, pageDur, beforeHookDur));
  offset += contextDur + pageDur + beforeHookDur;

  // Framework-injected load wait — not wasted
  const firstLoadDur = vary(380, 0.2);
  events.push({
    title: 'Wait for load state',
    category: 'wait',
    startedAt: offset,
    duration: firstLoadDur,
    status: 'passed',
    location: null,
  });
  offset += firstLoadDur;

  // Three explicit sleeps spread through the test — all wasted
  const sleeps = [vary(500, 0.15), vary(1000, 0.15), vary(500, 0.15)];
  for (let i = 0; i < sleeps.length; i++) {
    events.push({
      title: 'Wait for timeout',
      category: 'wait',
      startedAt: offset,
      duration: sleeps[i]!,
      status: 'wasted',
      location: `${file}:${line + i * 6}:5`,
    });
    offset += sleeps[i]!;

    // Framework wait between each explicit sleep
    if (i < sleeps.length - 1) {
      const fwDur = vary(Math.round(testDuration * 0.12), 0.2);
      events.push({
        title: 'Wait for load state',
        category: 'wait',
        startedAt: offset,
        duration: fwDur,
        status: 'passed',
        location: null,
      });
      offset += fwDur;
    }
  }

  // Final response wait — not wasted
  const navDur = vary(340, 0.2);
  events.push({
    title: 'Wait for response',
    category: 'wait',
    startedAt: offset,
    duration: navDur,
    status: 'passed',
    location: null,
  });
  offset += navDur;

  const afterHookDur = vary(95, 0.2);
  events.push(afterHooksEvent(Math.max(offset, testDuration - afterHookDur), afterHookDur));

  return events;
}

/**
 * Step events for a test running a story's authored steps: its fixtures and
 * the beforeEach hook that runs the authored navigation, a framework load
 * wait, and the after hooks at the end of the attempt. The test never sleeps,
 * so nothing is wasted. startedAt values are 0-based offsets remapped to
 * absolute epoch ms in workerLoop.
 */
function buildStoryStepEvents(
  attemptDuration: number,
  hooks: { context: number; page: number; beforeEach: number },
): Array<Record<string, unknown>> {
  const offset = hooks.context + hooks.page + hooks.beforeEach;
  const afterHookDur = vary(90, 0.2);
  return [
    beforeHooksEvent(0, hooks.context, hooks.page, hooks.beforeEach),
    {
      title: 'Wait for load state',
      category: 'wait',
      startedAt: offset,
      duration: vary(420, 0.25),
      status: 'passed',
      location: null,
    },
    afterHooksEvent(attemptDuration - afterHookDur, afterHookDur),
  ];
}

function baseTests(opts: BaseTestOptions): SimTest[] {
  const origin = scenarioOrigin(opts);
  return CHECKOUT_TESTS.map((t, i) => {
    const duration = vary(Math.round(t.duration * (opts.durationFactor ?? 1)), 0.12);
    const steps = buildSteps(t.title, duration, origin, { slowActions: opts.slowSteps });
    const slowest = steps.reduce((a, b) => (a.duration > b.duration ? a : b));
    const suite = SUITE_MAP[t.file];
    const stepEvents = opts.waitHeavy
      ? buildWaitHeavyStepEvents(duration, t.file, t.declLine)
      : buildStepEvents(duration);
    const wastedTimeMs = stepEvents
      .filter((e) => e.category === 'wait' && e.title === 'Wait for timeout')
      .reduce((sum, e) => sum + (e.duration as number), 0);

    return {
      file: t.file,
      title: t.title,
      location: `${t.file}:${t.declLine}:${t.declColumn}`,
      duration,
      attempts: [{ status: 'passed' as const }],
      steps,
      stepEvents,
      slowestStep: slowest.title,
      slowestStepDuration: slowest.duration,
      wastedTimeMs: wastedTimeMs > 0 ? wastedTimeMs : null,
      ...(opts.breakpoint && t.title === STUCK_TEST_TITLE
        ? {
            attempts: [
              { status: 'passed' as const, duration: duration + BREAKPOINT_STOP_MS, stopMs: BREAKPOINT_STOP_MS },
            ],
          }
        : {}),
      networkRequests: buildNetworkRequests(t.title, origin, { slow: opts.slowNetwork }),
      webVitals: buildWebVitals(t.title, origin, opts.slowNetwork),
      pageState: buildPageState(t.title, origin),
      origin,
      // Same deterministic tags/ownership the seed generator assigns, so
      // owner/priority/tag filters see simulated runs like seeded ones.
      tags: demoTags(t.file, i),
      locks: demoLocks(t.file, i),
      testMeta: demoTestMeta(t.file, i),
      externalId: demoExternalId(t.file, i),
      suitePath: suite?.suitePath,
      suiteConfig: suite?.suiteConfig,
      // The seeded runs' Chromium project, as a reporter always names its test's: each test then compares with its
      // seeded history, which is kept per browser.
      browser: BROWSER_CONFIGS.chromium,
    };
  });
}

/**
 * Every test in each Playwright project the seeded checkout runs run, in their order: what a run of the whole suite
 * runs. `tests` builds one project's tests, each call drawing its own durations.
 */
function inSeededProjects(tests: () => SimTest[]): SimTest[] {
  return CHECKOUT_PROJECT.browsers.flatMap((browser) =>
    tests().map((test) => ({ ...test, browser: seededBrowser(browser.projectName) })),
  );
}

/**
 * A run's tests with the checkout tests that skip in it skipped, as in the newest seeded runs: the CVV test switched
 * off with `test.fixme()`, and the expired-card test skipping itself without the card network sandbox. Only a test
 * that would pass cleanly is skipped, as the seed does.
 */
function withSkips(tests: SimTest[], environment: string): SimTest[] {
  return tests.map((test) => {
    const annotations = checkoutSkipAnnotations(test.title, environment, 0);
    const [only, ...more] = test.attempts;
    if (!annotations || more.length || only?.status !== 'passed' || only.stopMs || only.hangMs) return test;
    return {
      ...test,
      duration: 0,
      attempts: [{ status: 'skipped', duration: 0, testAnnotations: annotations }],
      steps: [],
      stepEvents: null,
      slowestStep: null,
      slowestStepDuration: null,
      wastedTimeMs: 0,
      networkRequests: [],
      webVitals: null,
      pageState: null,
    };
  });
}

/** The tests a scenario's run plans, with what skips in its environment skipped. */
function plannedTests(scenario: DemoScenario): SimTest[] {
  return withSkips(scenario.tests(scenario.environment), scenario.environment);
}

/**
 * A checkout test that fails at the step of its model on `subtitle` with `error`: its steps and requests end there,
 * the failing step taking the timeout its error waited, or its usual share of the test without one.
 */
function failAtStep(test: SimTest, subtitle: string, error: string, attempt: Partial<SimAttempt> = {}): void {
  const stop = testModelSteps(DEMO_PROJECT_ID, test.title, test.origin)!.findIndex((s) => s.subtitle === subtitle);
  const steps = stepsToFailure(test, stop, error);
  const duration = steps.reduce((sum, step) => sum + step.duration, 0);
  const slowest = steps.reduce((a, b) => (a.duration > b.duration ? a : b));
  test.steps = steps;
  test.stepEvents = buildStepEvents(duration);
  test.slowestStep = slowest.title;
  test.slowestStepDuration = slowest.duration;
  test.networkRequests = buildNetworkRequests(test.title, test.origin, { stop });
  test.pageState = buildPageState(test.title, test.origin, stop);
  test.modelStop = stop;
  test.attempts = [{ status: 'failed', duration, error, ...attempt }];
}

/**
 * A checkout test's steps up to the model step `stop`, which fails with `error`: it takes the timeout its error waited,
 * or its usual share of the test without one.
 */
function stepsToFailure(test: SimTest, stop: number, error: string): SimStep[] {
  const steps = buildSteps(test.title, test.duration, test.origin, { stop });
  const failing = steps.at(-1)!;
  const timeoutMs = Number(/Timeout:?\s+(\d+)ms/.exec(error)?.[1] ?? 0);
  if (timeoutMs) failing.duration = vary(timeoutMs, 0.02);
  failing.failed = true;
  failing.error = { message: error.split('\n')[0]! };
  return steps;
}

/** The index of the model step an error's innermost frame points at, in a checkout test. */
function errorStop(title: string, error: string): number {
  const location = /\n\s+at (?:.* \()?([^\s()]+:\d+:\d+)\)?/.exec(error)?.[1];
  return testModelStepIndex(DEMO_PROJECT_ID, title, location);
}

/** The checkout project's repository, whose history the demo's source control serves. */
const CHECKOUT_REPO = SCM_REPOS[DEMO_PROJECT_ID]!;

/**
 * A commit of the checkout repository's `main` by its short sha; without one, the commit after the seeded history,
 * which only simulated runs build.
 */
function checkoutCommit(short?: string) {
  const commits = CHECKOUT_REPO.commits.filter((c) => c.branch === CHECKOUT_REPO.defaultBranch);
  const commit = short ? commits.find((c) => c.sha.startsWith(short)) : CHECKOUT_REPO.simulatedHead;
  if (!commit) throw new Error(`demo simulator: no commit ${short} on the checkout repository's main`);
  return commit;
}

/** Where this browser keeps the builds simulated runs took, by Jenkins job. */
const SIMULATED_BUILDS_KEY = 'piwi-demo-simulated-builds';

/**
 * The next build of a Jenkins job: one past the latest the job ran, the seed's or a simulated run's. The count is
 * kept in this browser, so the job goes on counting across simulations, as Jenkins does across resets of the demo.
 */
function nextBuildNumber(job: string): string {
  let taken: Record<string, number> = {};
  try {
    taken = JSON.parse(localStorage.getItem(SIMULATED_BUILDS_KEY) ?? '{}') ?? {};
  } catch {
    // No storage: the job counts on from the seed.
  }
  const stored = Number(taken[job]);
  const next = Math.max(Number.isSafeInteger(stored) ? stored : 0, DEMO_JOB_LATEST_BUILDS[job] ?? 0) + 1;
  try {
    localStorage.setItem(SIMULATED_BUILDS_KEY, JSON.stringify({ ...taken, [job]: next }));
  } catch {
    // No storage: the next simulation takes the same build.
  }
  return String(next);
}

/**
 * A simulated run's metadata: the checkout commit it built (`commit`, a short sha of `main`; without one, the commit only simulated runs build), with
 * its author and message, and the next build of the Jenkins job the seeded runs of `main` ran in.
 */
function buildMetadata(
  opts: {
    commit?: string;
    relatedIssue?: string;
    customData?: Record<string, unknown>;
    ciInfo?: string | Record<string, string>;
    /** A run outside CI, with no build: from an editor. */
    ci?: false;
  } = {},
): Record<string, unknown> {
  const commit = checkoutCommit(opts.commit);
  const job = 'checkout';
  const buildNumber = opts.ci === false ? null : nextBuildNumber(job);
  return {
    // The checkout suite runs in the Jenkins job its CI action re-runs failures in, as the seeded runs do.
    ...(buildNumber
      ? { ci: { provider: 'Jenkins', buildNumber, jobName: job, buildUrl: `${jenkinsJobUrl(job)}${buildNumber}/` } }
      : {}),
    scm: {
      commit: commit.sha,
      branch: commit.branch,
      author: commit.author,
      commitMessage: commit.message,
      remoteUrl: CHECKOUT_REPO.repositoryUrl,
    },
    ...(opts.relatedIssue ? { relatedIssue: opts.relatedIssue } : {}),
    ...(opts.customData ? { customData: opts.customData } : {}),
    ...(opts.ciInfo ? { ciInfo: opts.ciInfo } : {}),
  };
}

/**
 * The checkout suite's first two tests time out on the Pay button, with the seeded cluster 1's exact errors, steps and
 * evidence, so they join that cluster rather than splitting into a lookalike.
 */
function withPayTimeouts(tests: SimTest[]): SimTest[] {
  for (const i of [0, 1]) asPayTimeout(tests, i);
  return tests;
}

/**
 * The checkout suite's `i`th test (0 or 1) times out on the Pay button, as `withPayTimeouts` has it, after waiting
 * `hangMs` more on that click: a test that hangs there, which the stuck scenario's PayPal test does.
 */
function asPayTimeout(tests: SimTest[], i: number, hangMs = 0): void {
  const failingCase = CLUSTER1_STORY.failingCases[i]!;
  // The story's own steps once the fixtures are set up: the beforeEach
  // navigation, the checkout fields, then the Pay click the test timeout
  // stops, with the story's evidence placed around it. Every time is in
  // ms from the attempt's start, which workerLoop stamps on.
  const scale = vary(1000, 0.1) / 1000;
  const context = vary(75, 0.2);
  const page = vary(55, 0.2);
  const placed = authoredFailureSteps(failingCase, { scale, startMs: context + page })!;
  const payClick = placed.at(-1)!;
  const failedDuration = payClick.at + payClick.duration + FAILURE_TEARDOWN_MS;
  const times = storyEvidenceTimes(CLUSTER1_STORY, payClick);
  const slowest = placed.reduce((a, b) => (a.duration > b.duration ? a : b));
  tests[i]!.relativeTimes = true;
  tests[i]!.steps = placed;
  tests[i]!.slowestStep = slowest.title;
  tests[i]!.slowestStepDuration = slowest.duration;
  tests[i]!.stepEvents = buildStoryStepEvents(failedDuration + hangMs, {
    context,
    page,
    beforeEach: authoredBeforeEachMs(failingCase, { scale }),
  });
  tests[i]!.wastedTimeMs = null;
  const stop = testModelStepIndex(DEMO_PROJECT_ID, failingCase.title, payClick.location);
  tests[i]!.pageState = {
    ...buildPageState(failingCase.title, tests[i]!.origin, stop),
    ...CLUSTER1_STORY.evidence.pageInteraction,
  };
  tests[i]!.modelStop = stop;
  tests[i]!.attempts = [
    {
      status: 'failed',
      duration: failedDuration + hangMs,
      ...(hangMs ? { hangMs } : {}),
      error: failingCase.error,
      consoleLogs: themedConsoleLogs(CLUSTER1_STORY.evidence.consoleOnFail, 0, times.console),
      // The first holder also leaves a confirm dialog open at the failure
      // moment — it blocks the page until dismissed, so the Pay action
      // never resolves. Feeds the dialogs lane and the dialog clue.
      dialogs:
        i === 0 && CLUSTER1_STORY.evidence.dialogOnFail
          ? [{ ...CLUSTER1_STORY.evidence.dialogOnFail, closedAt: times.dialogClosedAt }]
          : undefined,
      testSource: buildTestSource(CLUSTER1_STORY, failingCase, CHECKOUT_TESTS[i]!.declLine),
      testSourceFrames: buildSourceFrames(failingCase),
      stdout: CLUSTER1_STORY.evidence.outputOnFail?.stdout ?? null,
      stderr: CLUSTER1_STORY.evidence.outputOnFail?.stderr ?? null,
    },
  ];
  // Merge in the story's own themed evidence (a slow quote request, not
  // a payment failure — the Pay button times out because the quote
  // never resolves in time, not because payment itself errors). The
  // quote starts where the story puts it, and the payment authorization
  // the Pay click would send never goes out.
  const own = CLUSTER1_STORY.evidence.failingNetwork ?? [];
  const skipped = [...own, ...(CLUSTER1_STORY.evidence.unreachedNetwork ?? [])];
  const base = buildNetworkRequests(failingCase.title, tests[i]!.origin, { stop }).filter(
    (r) => !skipped.some((o) => o.method === r.method && o.url === r.url),
  );
  tests[i]!.networkRequests = [
    ...withStartTimes(base, 0),
    ...own.map((o, k) => ({ ...o, startTime: times.requests[k]! })),
  ];
}

/**
 * The checkout suite while staging refuses every connection: each test fails on its first navigation, with the error
 * and the refused document request the seeded incident run holds, and nothing the page would have given past it.
 */
function stagingDownTests(environment: string): SimTest[] {
  return baseTests({ environment }).map((test, i) => {
    const duration = vary(160, 0.3);
    return {
      ...test,
      duration,
      relativeTimes: true,
      attempts: [{ status: 'failed' as const, duration, error: incidentNavigationError(CHECKOUT_TESTS[i]!) }],
      steps: [],
      stepEvents: null,
      slowestStep: null,
      slowestStepDuration: null,
      wastedTimeMs: null,
      networkRequests: [
        {
          method: 'GET',
          url: incidentUrl(test),
          status: 0,
          duration: duration - 20,
          startTime: 10,
          resourceType: 'document',
          failure: 'net::ERR_CONNECTION_REFUSED',
        },
      ],
      webVitals: null,
      pageState: null,
    };
  });
}

/** The page of a finished run's first failed execution, with `query`; the run's own page when it has none. */
async function failedExecutionPath(runId: number, query = ''): Promise<string> {
  try {
    const run = await $fetch<TestRunDetails>(`/api/test-runs/${runId}?stepEvents=false`);
    const failed = run.testCases?.find((c) => c.status === 'failed');
    if (failed) return `/test-run-cases/${failed.executionId}${query}`;
  } catch {
    // The run's page leads there too.
  }
  return `/test-runs/${runId}`;
}

// ── Scenarios ──────────────────────────────────────────────────────────────

export const DEMO_SCENARIOS: DemoScenario[] = [
  {
    id: 'passing',
    label: 'Passing run',
    description:
      'The checkout tests pass in each browser project across 4 parallel workers, the switched-off CVV test skipped',
    icon: 'i-lucide-circle-check-big',
    group: 'results',
    speed: 1.5,
    workers: 4,
    environment: 'staging',
    runLabel: 'release-v2.3.1',
    metadata: () =>
      buildMetadata({
        customData: { deployId: 'deploy-2026-06-11.3', region: 'eu-west-1' },
      }),
    tests: (environment) => inSeededProjects(() => baseTests({ environment })),
  },
  {
    id: 'failures',
    label: 'Run with failures',
    description: 'A recurring timeout cluster plus a brand-new failure',
    icon: 'i-lucide-circle-x',
    group: 'results',
    result: {
      text: 'Two tests timed out on the Pay button and joined its recurring cluster; the strict-mode error opened a new one.',
      link: { label: 'Open the cluster', to: () => `/failure-clusters/${CLUSTER1_STORY.clusterId}` },
    },
    speed: 3,
    workers: 4,
    environment: 'staging',
    metadata: () =>
      buildMetadata({
        relatedIssue: `${CHECKOUT_REPO.repositoryUrl}/issues/421`,
      }),
    tests: (environment) => {
      const tests = withPayTimeouts(baseTests({ environment }));
      // One test fails with a new error signature — a brand-new cluster
      failAtStep(tests[2]!, APPLE_PAY_BUTTON, NEW_STRICT_MODE_ERROR, { ariaSnapshot: STRICT_MODE_ARIA_SNAPSHOT });
      return tests;
    },
  },
  {
    id: 'flaky',
    label: 'Flaky retries',
    description: 'Two tests fail, then pass on retry — the run stays green',
    icon: 'i-lucide-repeat-2',
    group: 'results',
    result: {
      text: 'Two tests failed, then passed on retry: the run stays green and counts them as flaky.',
      link: { label: 'Flaky tests', to: () => `/projects/${DEMO_PROJECT_ID}?tab=flaky-tests` },
    },
    speed: 1.5,
    workers: 4,
    environment: 'staging',
    metadata: () => buildMetadata(),
    tests: (environment) => {
      const tests = baseTests({ environment });
      // The discount test fails its first attempt as its seeded flaky runs do; the cart total test reads the total
      // before the recalculation settles.
      for (const [title, error] of [
        [DISCOUNT_TITLE, CHECKOUT_FLAKY_ERROR],
        [CART_TOTAL_TITLE, FLAKY_ASSERTION_ERROR],
      ] as const) {
        const test = tests.find((t) => t.title === title)!;
        const failedSteps = stepsToFailure(test, errorStop(title, error), error);
        test.attempts = [
          {
            status: 'failed',
            duration: failedSteps.reduce((sum, step) => sum + step.duration, 0),
            error,
            testAnnotations: [{ type: 'slow' }],
          },
          { status: 'passed', duration: test.duration, testAnnotations: [{ type: 'slow' }] },
        ];
      }
      return tests;
    },
  },
  {
    id: 'regression',
    label: 'Performance regression',
    description: 'Everything passes, but ~2× slower with degraded endpoints',
    icon: 'i-lucide-trending-down',
    group: 'speed',
    result: {
      text: 'Every test passed, about twice as slow as before: the run’s Changes tab lists each one that got slower.',
      link: { label: 'Open Changes', to: (runId) => `/test-runs/${runId}?tab=changes` },
    },
    speed: 3.5,
    workers: 4,
    environment: 'staging',
    metadata: () => buildMetadata(),
    tests: (environment) => baseTests({ environment, durationFactor: 2.3, slowNetwork: true, slowSteps: true }),
  },
  {
    id: 'interrupted',
    label: 'Interrupted run',
    description: 'The CI job is killed partway through the suite',
    icon: 'i-lucide-octagon-x',
    group: 'results',
    result: {
      text: 'The job was killed after 7 tests: the tests it was running were interrupted, and the rest did not run.',
    },
    speed: 1.5,
    workers: 4,
    environment: 'integration',
    stopAfter: 7,
    metadata: () => buildMetadata(),
    tests: (environment) => baseTests({ environment }),
  },
  {
    id: 'max-failures',
    label: 'Stopped at max failures',
    description: 'Two Pay-button timeouts use up the failure budget, so the suite stops early',
    icon: 'i-lucide-ban',
    group: 'results',
    result: {
      text: 'The run stopped at its budget of 2 failures: the header says so, and the tests it never reached did not run.',
    },
    speed: 5,
    workers: 2,
    maxFailures: 2,
    environment: 'staging',
    metadata: () => buildMetadata(),
    tests: (environment) => withPayTimeouts(baseTests({ environment })),
  },
  {
    id: 'cross-browser',
    label: 'Cross-browser run',
    description: 'Tests spread across Chromium, Firefox, and WebKit in parallel',
    icon: 'i-lucide-globe',
    group: 'setups',
    speed: 2,
    workers: 3,
    environment: 'staging',
    metadata: () => buildMetadata(),
    tests: (environment) => {
      const browserKeys = ['chromium', 'firefox', 'webkit'];
      return baseTests({ environment }).map((t, i) => ({
        ...t,
        browser: BROWSER_CONFIGS[browserKeys[i % browserKeys.length]!],
      }));
    },
  },
  {
    id: 'sharded',
    label: 'Sharded run (2 shards)',
    description: 'Tests split across 2 parallel CI shards that merge into one run, each with its own machine',
    icon: 'i-lucide-layers',
    group: 'setups',
    tab: 'timeline',
    result: {
      text: 'Both shards reported into one run: the Timeline lays out each shard’s workers side by side.',
    },
    speed: 2.5,
    workers: 3,
    shardCount: 2,
    environment: 'integration',
    resources: 'clean',
    metadata: () =>
      buildMetadata({
        ciInfo: { provider: 'Jenkins', job: 'checkout' },
      }),
    tests: (environment) => baseTests({ environment, durationFactor: 0.8 }),
  },
  {
    id: 'sharded-cross-browser',
    label: 'Sharded cross-browser run',
    description: 'Every test in Chromium and Firefox, split across 2 CI shards that each run one browser',
    icon: 'i-lucide-layers-2',
    group: 'setups',
    tab: 'timeline',
    result: {
      text: 'Each shard ran one browser, and both listed the run’s two projects: against a baseline that ran three, the Changes tab shows the browsers that changed.',
      link: { label: 'Open Changes', to: (runId) => `/test-runs/${runId}?tab=changes` },
    },
    speed: 2.5,
    workers: 4,
    shardCount: 2,
    environment: 'staging',
    metadata: () =>
      buildMetadata({
        ciInfo: { provider: 'Jenkins', job: 'checkout' },
      }),
    // Playwright hands each shard a contiguous slice of the run's tests, project by project, so two projects of the
    // same size give each shard one browser. Interleaved, the round-robin split does the same: shard 1 runs every
    // Chromium test and shard 2 every Firefox one.
    tests: (environment) => {
      const firefox = baseTests({ environment, durationFactor: 0.8 });
      return baseTests({ environment, durationFactor: 0.8 }).flatMap((t, i) => [
        t,
        { ...firefox[i]!, browser: BROWSER_CONFIGS.firefox },
      ]);
    },
  },
  {
    id: 'wait-heavy',
    label: 'Wait-heavy run',
    description: 'Tests peppered with explicit waitForTimeout sleeps — wasted-time breakdown per test',
    icon: 'i-lucide-timer',
    group: 'speed',
    result: {
      text: 'Each test row shows the time its fixed waits wasted: sort the list by Wasted to rank them.',
    },
    speed: 4,
    workers: 4,
    environment: 'staging',
    metadata: () => buildMetadata(),
    tests: (environment) => baseTests({ environment, waitHeavy: true }),
  },
  {
    id: 'stuck',
    label: 'Stuck test',
    description:
      'A PayPal checkout waits on a Pay button that stays disabled: its row turns Stuck? while the other tests go on',
    icon: 'i-lucide-hourglass',
    group: 'causes',
    result: {
      text: 'The PayPal test ran past its usual time, so its row read Stuck? and its Timeline bar turned amber until its click timed out.',
    },
    speed: 15,
    workers: 3,
    environment: 'staging',
    metadata: () => buildMetadata(),
    // The PayPal checkout test waits `STUCK_HANG_MS` on its Pay click, the button disabled for good, then fails with
    // its seeded story's error: a failure, so it never becomes one of the passes a later stuck check reads.
    tests: (environment) => {
      const tests = baseTests({ environment });
      asPayTimeout(
        tests,
        CHECKOUT_TESTS.findIndex((t) => t.title === STUCK_TEST_TITLE),
        STUCK_HANG_MS,
      );
      return tests;
    },
  },
  {
    id: 'breakpoint',
    label: 'Stopped at a breakpoint',
    description:
      'A run from VS Code: the PayPal checkout stands at a breakpoint, and its row says where instead of Stuck?',
    icon: 'i-lucide-circle-pause',
    group: 'causes',
    result: {
      text: 'The PayPal test stood at its breakpoint for five minutes: its row said where, and the stop never counted as stuck.',
    },
    speed: 15,
    workers: 3,
    environment: 'local',
    metadata: () => {
      const metadata = buildMetadata({ ci: false });
      const ref = `terminal-4242-${Date.now()}`;
      return {
        ...metadata,
        piwiOrigin: { kind: 'editor' },
        piwiRunRef: ref,
        piwiInteractive: { client: 'VS Code', ref },
      };
    },
    tests: (environment) => baseTests({ environment, breakpoint: true }),
  },
  {
    id: 'held-failure',
    label: 'Held CI failure',
    description:
      'A CI run: watch the Apple Pay test’s worker as it fails, and it waits at its failure for you until Let it go',
    icon: 'i-lucide-hand',
    group: 'causes',
    result: {
      text: 'Watched as it failed by someone who may control the run, the Apple Pay test waited at its failure, then ended as it failed. Unwatched, it ended at once.',
    },
    speed: 2,
    workers: 3,
    environment: 'staging',
    metadata: () =>
      buildMetadata({
        commit: 'f4c12a3',
      }),
    tests: (environment) => {
      const tests = baseTests({ environment });
      const i = tests.findIndex((t) => t.title === CLUSTER2_STORY.failingCases[0]!.title);
      const failingCase = CLUSTER2_STORY.failingCases[0]!;
      tests[i]!.attempts = [
        {
          status: 'failed',
          duration: vary(10400, 0.05),
          error: failingCase.error,
          heldMs: DEMO_HOLD_MS,
          ariaSnapshot: CLUSTER2_STORY.aria ?? undefined,
          testSource: buildTestSource(CLUSTER2_STORY, failingCase, CHECKOUT_TESTS[i]!.declLine),
          testSourceFrames: buildSourceFrames(failingCase),
        },
      ];
      return tests;
    },
  },
  {
    id: 'paused-ci',
    label: 'Paused CI test',
    description:
      'A CI run: watch a worker, Pause its test before its next call, look at its page, then Resume it or End the test',
    icon: 'i-lucide-pause',
    group: 'causes',
    result: {
      text: 'Paused by someone who may control the run, the test waited before its next call, then went on, or ended there skipped. Unpaused, the run ran as it would have.',
    },
    speed: 1,
    workers: 3,
    environment: 'staging',
    pausable: true,
    metadata: () =>
      buildMetadata({
        commit: 'f4c12a3',
      }),
    tests: (environment) => baseTests({ environment }),
  },
  {
    id: 'healing',
    label: 'Locator healing',
    description: 'A renamed field fails and joins the known cluster — watch the stale-aware recommendation',
    icon: 'i-lucide-wand-sparkles',
    group: 'causes',
    result: {
      text: 'The renamed field joined its known cluster, where healing finds the field under its new name.',
      link: { label: 'Open the cluster', to: () => `/failure-clusters/${CLUSTER2_STORY.clusterId}` },
    },
    speed: 2,
    workers: 4,
    environment: 'staging',
    metadata: () =>
      buildMetadata({
        commit: 'f4c12a3',
      }),
    tests: (environment) => {
      const tests = baseTests({ environment });
      // "should complete checkout with Apple Pay" — the seeded renamed-label
      // cluster's member case. Reusing its exact error (same embedded call
      // site as the seeded locator snapshot) means the healing lookup finds
      // the same stale-flagged recommendation immediately.
      const i = tests.findIndex((t) => t.title === CLUSTER2_STORY.failingCases[0]!.title);
      const failingCase = CLUSTER2_STORY.failingCases[0]!;
      tests[i]!.attempts = [
        {
          status: 'failed',
          duration: vary(10400, 0.05),
          error: failingCase.error,
          ariaSnapshot: CLUSTER2_STORY.aria ?? undefined,
          testSource: buildTestSource(CLUSTER2_STORY, failingCase, CHECKOUT_TESTS[i]!.declLine),
          testSourceFrames: buildSourceFrames(failingCase),
        },
      ];
      return tests;
    },
  },
  {
    id: 'leaky',
    label: 'Leaky run',
    description: 'A login fixture leaves a browser context open in every test, and the machine runs short of CPU',
    icon: 'i-lucide-droplets',
    group: 'speed',
    result: {
      text: 'The run’s Resources tab names the fixture that left a browser context open in every test.',
      link: { label: 'Open Resources', to: (runId) => `/test-runs/${runId}?tab=resources` },
    },
    speed: 2,
    workers: 4,
    environment: 'staging',
    resources: 'leaky',
    metadata: () => buildMetadata(),
    tests: (environment) => baseTests({ environment }),
  },
  {
    id: 'env-drift',
    label: 'Environment drift',
    description: 'A dark-mode, newer-Playwright run surfaces a visibility bug the light-mode baseline never hit',
    icon: 'i-lucide-moon',
    group: 'causes',
    result: {
      text: 'The failed test’s State tab compares its environment with the light-mode passes: dark color scheme, newer Playwright.',
      link: { label: 'Open the failure', to: (runId) => failedExecutionPath(runId, '?evidence=state') },
    },
    speed: 2,
    workers: 4,
    environment: 'staging',
    playwrightVersion: DEMO_NEXT_PLAYWRIGHT_VERSION,
    metadata: () => buildMetadata(),
    tests: (environment) => {
      const tests = baseTests({ environment });
      // Same browser identity (projectName) as the seeded light-mode passes,
      // so environment-diff baseline pinning (by browser_name) compares this
      // failure against them and surfaces exactly the colorScheme + Playwright
      // version drift as the diff.
      const darkChromium = { ...BROWSER_CONFIGS.chromium, colorScheme: 'dark' };
      for (const t of tests) t.browser = darkChromium;
      failAtStep(
        tests.find((t) => t.title === EXPIRED_CARD_TITLE)!,
        EXPIRED_CARD_MESSAGE,
        ENV_DRIFT_ERROR,
      );
      return tests;
    },
  },
  {
    id: 'staging-down',
    label: 'Staging down',
    description: 'Staging refuses every connection: the run is flagged as an environment incident, not counted',
    icon: 'i-lucide-server-off',
    group: 'causes',
    result: {
      text: `Every test failed reaching ${INCIDENT_HOST}: the run is an environment incident, kept out of flaky scores, baselines and notifications.`,
    },
    speed: 2,
    workers: 4,
    environment: 'staging',
    baseURL: `https://${INCIDENT_HOST}`,
    metadata: () => buildMetadata(),
    tests: (environment) => stagingDownTests(environment),
  },
];

// ── Simulation engine ──────────────────────────────────────────────────────

export interface SimulationHooks {
  /** Run row created (status 'initializing') — good time to navigate to it */
  onRunCreated?: (runId: number, projectId: number) => void;
  onProgress?: (completed: number, failed: number, total: number) => void;
  onFinished?: (runId: number, status: string) => void;
}

export interface SimulationController {
  /** Request the run to stop: the tests in flight end interrupted and the rest never run (→ 'interrupted') */
  stopped: boolean;
}

const INIT_DELAY_MS = 1800;
/** How long the run's global setup took before its tests and its global teardown after them, on the run's clock. */
const GLOBAL_SETUP_MS = 5600;
const GLOBAL_TEARDOWN_MS = 500;
/** How often a held failure looks whether it was let go, in wall-clock ms. */
const HOLD_TICK_MS = 250;
const WORKER_GAP_MS = 250;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Drives one scenario through the reporter protocol. Resolves when the run
 * has finished (or was interrupted via the controller).
 */
/**
 * Run a sharded simulation: split the scenario's tests across `scenario.shardCount`
 * parallel shards that share the same runLabel, each with its own stream token.
 * The server merges them into a single run.
 */
async function runShardedSimulation(
  scenario: DemoScenario,
  hooks: SimulationHooks = {},
  ctl: SimulationController = { stopped: false },
): Promise<{ runId: number; status: string }> {
  const shardCount = scenario.shardCount ?? 2;
  const allTests = plannedTests(scenario);
  const runLabel = `sim-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  // Split tests round-robin across shards
  const shardedTests = Array.from({ length: shardCount }, () => [] as SimTest[]);
  for (let i = 0; i < allTests.length; i++) {
    shardedTests[i % shardCount]!.push(allTests[i]!);
  }

  // Create shard-specific scenarios (override tests + workers per shard). The shards are one CI build, so they share
  // its metadata and its build number.
  const metadata = scenario.metadata();
  const shardScenarios = shardedTests.map((tests) => {
    const { shardCount: _, ...rest } = scenario;
    return {
      ...rest,
      workers: Math.max(1, Math.ceil(scenario.workers / shardCount)),
      tests: () => tests,
      metadata: () => metadata,
    };
  });

  // Each shard counts its own tests: the run's progress is their sum.
  const progress = shardedTests.map(() => ({ completed: 0, failed: 0 }));
  let createdFired = false;
  const shardHooks = (shard: number): SimulationHooks => ({
    onRunCreated: (runId, projectId) => {
      // Only fire once (first shard to call setup creates the run)
      if (!createdFired) {
        createdFired = true;
        hooks.onRunCreated?.(runId, projectId);
      }
    },
    onProgress: (completed, failed) => {
      progress[shard] = { completed, failed };
      hooks.onProgress?.(
        progress.reduce((sum, p) => sum + p.completed, 0),
        progress.reduce((sum, p) => sum + p.failed, 0),
        allTests.length,
      );
    },
  });

  const results = await Promise.all(
    shardScenarios.map((s, i) =>
      runSingleSimulation(s as DemoScenario, shardHooks(i), ctl, {
        shardIndex: i + 1,
        shardTotal: shardCount,
        runLabel,
        workerOffset: i * Math.max(1, Math.ceil(scenario.workers / shardCount)),
        runTests: allTests,
      }),
    ),
  );

  // Aggregate status: failed if any shard failed, else interrupted if any shard was cut short
  const finalStatus = results.some((r) => r.status === 'failed')
    ? 'failed'
    : results.some((r) => r.status === 'interrupted')
      ? 'interrupted'
      : 'passed';
  const runId = results.find((r) => r.runId)?.runId ?? 0;
  hooks.onFinished?.(runId, finalStatus);
  return { runId, status: finalStatus };
}

export async function runSimulation(
  scenario: DemoScenario,
  hooks: SimulationHooks = {},
  ctl: SimulationController = { stopped: false },
): Promise<{ runId: number; status: string }> {
  // One build: its deploy and every shard of its run read the same metadata.
  const metadata = scenario.metadata();
  const built = { ...scenario, metadata: () => metadata };
  await postDeploy(built.environment, metadata);
  if (built.shardCount && built.shardCount > 1) {
    return runShardedSimulation(built, hooks, ctl);
  }

  return runSingleSimulation(built, hooks, ctl);
}

/** The environment the checkout's deploy pipeline deploys and marks, as in the seed: its CI environment. */
const DEPLOYED_ENVIRONMENT = 'staging';

/**
 * The deploy a simulated run of the deployed environment tests: when the commit it builds ships code and the
 * environment's latest deploy is another commit, the deploy pipeline posts its marker as the run starts, as the
 * seed's does, so the run reads its application at that commit. A persona that may not write markers posts none, and
 * the run reads the deploy before.
 */
async function postDeploy(environment: string, metadata: Record<string, unknown>): Promise<void> {
  const scm = metadata.scm as { commit?: string; commitMessage?: string } | undefined;
  if (environment !== DEPLOYED_ENVIRONMENT || !scm?.commit || !shipsCode(scm.commitMessage ?? '')) return;
  const markersUrl = `/api/projects/${DEMO_PROJECT_ID}/markers`;
  try {
    const { items } = await $fetch<{
      items: Array<{ category: string; environment: string | null; commit: string | null }>;
    }>(markersUrl);
    const deploys = items.filter((m) => m.category === 'deploy' && m.environment === DEPLOYED_ENVIRONMENT);
    if (deploys.at(-1)?.commit === scm.commit.toLowerCase()) return;
    await $fetch(markersUrl, {
      method: 'POST',
      body: {
        label: `Staging deploy ${deploys.length + 1}`,
        occurredAt: new Date().toISOString(),
        category: 'deploy',
        environment: DEPLOYED_ENVIRONMENT,
        commit: scm.commit,
        description: 'Posted by the deploy pipeline.',
      },
    });
  } catch {
    // Not allowed to write markers: staging keeps its deploy.
  }
}

async function runSingleSimulation(
  scenario: DemoScenario,
  hooks: SimulationHooks = {},
  ctl: SimulationController = { stopped: false },
  shardOverride?: {
    shardIndex: number;
    shardTotal: number;
    runLabel: string;
    workerOffset?: number;
    /** Every test of the run, across its shards. */
    runTests?: SimTest[];
  },
): Promise<{ runId: number; status: string }> {
  const tests = plannedTests(scenario);
  const startTime = new Date();
  const runLabel = shardOverride?.runLabel;
  const instanceId = runLabel ? `${simulatorInstanceId()}|${runLabel}` : simulatorInstanceId();
  // Each shard lists the same projects, as every shard's reporter reads the
  // same config: the projects the run's tests run, across its shards.
  const runTests = shardOverride?.runTests ?? tests;
  const metadata: Record<string, unknown> = {
    ...scenario.metadata(),
    htmlReport: demoHtmlReport(
      runTests.map((t) => t.browser),
      scenario.baseURL,
    ),
  };

  const setupBranch = (metadata.scm as { branch?: string } | undefined)?.branch;
  const setup = await $fetch<{ runId: number; projectId: number; setupToken: string }>('/api/test-runs/setup', {
    method: 'POST',
    body: {
      projectName: DEMO_PROJECT_NAME,
      startTime: startTime.toISOString(),
      environment: scenario.environment,
      label: scenario.runLabel || null,
      instanceId,
      playwrightVersion: scenario.playwrightVersion ?? DEMO_PLAYWRIGHT_VERSION,
      reporterVersion: DEMO_PIWI_VERSION,
      shardIndex: shardOverride?.shardIndex,
      shardTotal: shardOverride?.shardTotal,
      // The run's origin and, on a CI, its branch, as the reporter sends them at its global setup (`PIWI_ORIGIN`, else
      // CI or local; the branch the CI names): its name and the rest of its metadata come with its `/begin`.
      metadata: {
        piwiOrigin: metadata.piwiOrigin ?? { kind: metadata.ci ? 'ci' : 'local' },
        ...(metadata.ci && setupBranch ? { scm: { branch: setupBranch } } : {}),
      },
    },
  });
  const runId = setup.runId;
  hooks.onRunCreated?.(runId, setup.projectId);

  // Let the 'initializing' state be visible for a moment, like a real global setup
  await sleep(INIT_DELAY_MS / scenario.speed);

  const begin = await $fetch<{ streamToken: string }>(`/api/test-runs/${runId}/begin`, {
    method: 'POST',
    body: {
      setupToken: setup.setupToken,
      // Matches the real reporter (stream-manager.ts), which reports the planned
      // suite size up front so the dashboard shows the real total from the first
      // render; the per-status counters build up from the streamed events, and
      // the total is not incremented per row.
      totalTests: tests.length,
      metadata,
      playwrightVersion: scenario.playwrightVersion ?? DEMO_PLAYWRIGHT_VERSION,
      reporterVersion: DEMO_PIWI_VERSION,
      shardIndex: shardOverride?.shardIndex,
      shardTotal: shardOverride?.shardTotal,
      // The runner snapshot rides on `/begin`, as the reporter sends it.
      environments: [demoCiRunner({ shardIndex: shardOverride?.shardIndex ?? null })],
    },
  });
  const streamToken = begin.streamToken;

  const virtualStart = startTime.getTime();
  const stopAfter = scenario.stopAfter ?? Infinity;
  const durations: number[] = [];
  let completed = 0;
  let failedCount = 0;
  let flakyCount = 0;
  let interruptedCount = 0;
  let skippedCount = 0;
  let queueIndex = 0;
  let virtualEnd = virtualStart;

  // What each execution cost, when the scenario sends it, and the tests each
  // worker ran (their virtual spans), for the run's report.
  const testsByWorker = new Map<number, Array<[number, number]>>();
  let artifactBytes = 0;
  let executionSeq = 0;
  function executionResources(durationMs: number, openAtStart: number) {
    if (!scenario.resources) return null;
    const resources = demoExecutionResources({
      seq: executionSeq++,
      durationMs,
      openAtStart,
      leaky: scenario.resources === 'leaky',
    });
    artifactBytes += Object.values(resources.artifactBytes ?? {}).reduce((sum, n) => sum + (n ?? 0), 0);
    return resources;
  }

  // The run's report as it would read with the tests run so far, for the
  // live resources and for the finish.
  function resourceReport() {
    return demoResourceReport({
      leaky: scenario.resources === 'leaky',
      wallMs: virtualEnd - virtualStart,
      workers: [...testsByWorker.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([worker, spans]) => ({ worker, tests: spans.length, spans })),
      fixtureFile: 'tests/checkout/fixtures.ts',
      handleTest: { title: CHECKOUT_TESTS.at(-1)!.title, file: CHECKOUT_TESTS.at(-1)!.file },
      artifactBytes,
      shardIndex: shardOverride?.shardIndex ?? null,
    });
  }

  // What the run used so far, as a reporter posts it while someone watches the
  // run. The demo keeps nothing between posts, so each one holds every point.
  function postLiveResources(): void {
    if (!scenario.resources) return;
    const report = resourceReport();
    if (!report.timeline) return;
    const machine = report.profile?.machine;
    $fetch(`/api/test-runs/${runId}/live-resources`, {
      method: 'POST',
      body: {
        streamToken,
        shardIndex: shardOverride?.shardIndex ?? null,
        reset: true,
        timeline: report.timeline,
        memoryCapacityBytes: machine ? (machine.memoryLimitBytes ?? machine.memoryBytes) : null,
        memoryKind: report.profile?.memory.kind ?? null,
      },
    }).catch(() => {
      // A lost post costs a moment of the chart, never the run.
    });
  }

  async function postEvents(events: Array<Record<string, unknown>>): Promise<void> {
    await $fetch(`/api/test-runs/${runId}/events`, {
      method: 'POST',
      body: { streamToken, testCases: events },
    });
  }

  /** The attempts the run's workers began, which names each attempt's calls (`demoCallId`). */
  let attemptsRun = 0;

  /** What a worker of the run says to the views of it (`app/demo/live-calls.ts`). */
  function say(message: LiveViewerMessage): void {
    publishDemoLiveMessage(runId, message);
  }

  /** A CI worker's held failure, or its end (null), as it posts it to the run's live view. */
  /** A CI worker's held failure, or its end (null), as it posts it to the run's live view: whether it is held. */
  async function postLiveStop(worker: LiveWorkerId, stop: Record<string, unknown> | null): Promise<boolean> {
    const answer = await $fetch<{ held?: boolean }>(`/api/test-runs/${runId}/live-view`, {
      method: 'POST',
      body: { type: 'stop', ...worker, stop },
    }).catch(() => null);
    return answer?.held === true;
  }

  /** Say that a CI worker can pause its test (`pauses`), as its stream opens, or forget it as it ends. */
  async function postLivePauses(worker: LiveWorkerId, pauses: boolean): Promise<void> {
    await $fetch(`/api/test-runs/${runId}/live-view`, {
      method: 'POST',
      body: { type: 'stop', ...worker, stop: null, pauses },
    }).catch(() => null);
  }

  /** Why a simulated CI worker drops a Pause, as a CI worker says it (`pause-asked`). */
  const DROPPED = {
    noTest: 'No test runs on this worker now.',
    resumed: 'Resume came before the test paused.',
    ended: 'The test ended before its next call.',
    left: 'Nobody who may control the run watches this worker in full now.',
  };
  /** Drop `worker`'s Pause no call took, saying why. */
  async function dropPause(worker: LiveWorkerId, why: string): Promise<void> {
    await $fetch(`/api/test-runs/${runId}/live-view`, {
      method: 'POST',
      body: { type: 'stop', ...worker, stop: null, dropped: why },
    }).catch(() => null);
  }

  /**
   * The Pause each worker of the run was asked and no call took yet, the workers whose test runs now, and how each
   * worker's pause ends: on Resume, or on End the test with who asked it.
   */
  const pauseAsked = new Set<number>();
  const testRunning = new Set<number>();
  const pauseEnds = new Map<number, (how: 'resume' | 'end', by: string | null) => void>();
  const unhearControl = scenario.pausable
    ? subscribeDemoEvents((message) => {
        if (message.scope !== 'control' || message.runId !== runId) return;
        const command: LiveControlCommand = message.command;
        const { worker } = message;
        if (command === 'pause') {
          // As a CI worker refuses one with no test running.
          if (testRunning.has(worker.worker)) pauseAsked.add(worker.worker);
          else void dropPause(worker, DROPPED.noTest);
        } else if (pauseEnds.has(worker.worker)) {
          pauseEnds.get(worker.worker)!(command === 'end' ? 'end' : 'resume', message.by ?? null);
        } else if (command === 'resume' && pauseAsked.delete(worker.worker)) {
          void dropPause(worker, DROPPED.resumed);
        }
      })
    : () => undefined;

  /**
   * Pause `worker`'s test before its next call at `stop`, as a CI worker pauses for a Pause the demo took: `ms` long at
   * most, until **Resume** or **End the test** comes over the demo's channel, the view stops showing it, or the run
   * stops; the worker then posts its end. Resolves how it ended (`end` for End the test, with who asked it).
   */
  async function pauseTest(
    worker: LiveWorkerId,
    stop: Record<string, unknown>,
    ms: number,
  ): Promise<{ how: 'resume' | 'end'; by: string | null }> {
    let ended: { how: 'resume' | 'end'; by: string | null } | null = null;
    pauseEnds.set(worker.worker, (how, by) => (ended = { how, by }));
    try {
      if (!(await postLiveStop(worker, stop))) return { how: 'resume', by: null };
      for (let waited = 0; waited < ms && !ended && !ctl.stopped; waited += HOLD_TICK_MS) {
        await sleep(HOLD_TICK_MS);
        if (!demoWatchShows(runId, worker)) break;
      }
      await postLiveStop(worker, null);
      return ended ?? { how: 'resume', by: null };
    } finally {
      pauseEnds.delete(worker.worker);
    }
  }

  /**
   * Hold a failure of `worker` at `stop`, as a CI worker holds one: only while a view of this page shows the worker in
   * full and the demo takes the hold (the project holds failing CI tests, and the person acting may control the run),
   * `ms` long at most, until **Let it go** of it comes over the demo's channel, the view stops showing it, or the run
   * stops; the worker then posts its end.
   */
  async function holdFailure(worker: LiveWorkerId, stop: Record<string, unknown>, ms: number): Promise<void> {
    if (!demoWatchShows(runId, worker)) return;
    let letGo = false;
    const unhear = subscribeDemoEvents((message) => {
      if (message.scope === 'let-go' && message.runId === runId && message.worker.worker === worker.worker) {
        letGo = true;
      }
    });
    try {
      if (!(await postLiveStop(worker, stop))) return;
      for (let waited = 0; waited < ms && !letGo && !ctl.stopped; waited += HOLD_TICK_MS) {
        await sleep(HOLD_TICK_MS);
        if (!demoWatchShows(runId, worker)) break;
      }
      await postLiveStop(worker, null);
    } finally {
      unhear();
    }
  }

  /** The run's heartbeat, with the virtual time a hanging attempt reached (`SimAttempt.hangMs`). */
  async function postHeartbeat(at: number): Promise<void> {
    await $fetch(`/api/test-runs/${runId}/heartbeat`, { method: 'POST', body: { streamToken, at } }).catch(() => {});
  }

  // The run is cut short once the demo stops it, `stopAfter` tests completed or `maxFailures` tests failed: as when
  // Playwright is interrupted, no test or retry starts any more, and a test in flight ends `interrupted`.
  const maxFailures = scenario.maxFailures ?? Infinity;
  const cutShort = () => ctl.stopped || completed >= stopAfter || failedCount >= maxFailures;

  /** A skipped test's result, with no worker, no lane and no step, as the seed stores a skipped execution. */
  async function postSkipped(test: SimTest, startedAt: number): Promise<void> {
    await postEvents([
      {
        type: 'complete',
        title: test.title,
        location: test.location,
        status: 'skipped',
        duration: 0,
        timeout: 30000,
        error: null,
        retries: 0,
        repeatEachIndex: 0,
        attempts: [{ retry: 0, status: 'skipped', duration: 0, startedAt }],
        steps: [],
        stepEvents: null,
        networkRequests: [],
        workerIndex: null,
        parallelIndex: null,
        shardIndex: shardOverride?.shardIndex ?? null,
        startedAt,
        browser: test.browser ?? null,
        suitePath: test.suitePath ?? null,
        suiteConfig: test.suiteConfig ?? null,
        tags: test.tags,
        locks: test.locks,
        testMeta: test.testMeta,
        testAnnotations: test.attempts[0]!.testAnnotations ?? null,
      },
    ]);
  }

  // Each simulated worker pulls tests from a shared queue, mirroring how
  // Playwright distributes tests across parallel workers. Timestamps and
  // durations are reported on a virtual clock so the persisted data stays
  // realistic even though events stream `speed`× faster. A worker holds its
  // shard's lane `parallelIndex` from start to end.
  async function workerLoop(workerIndex: number, parallelIndex: number): Promise<void> {
    let virtualNow = virtualStart + INIT_DELAY_MS;
    // The executions this worker ran so far: in a leaky run each left its page open.
    let ranInWorker = 0;
    /** This worker as a view of the run names it: its shard, its index and its lane. */
    const liveWorker: LiveWorkerId = {
      shard: shardOverride?.shardIndex ?? null,
      worker: workerIndex,
      slot: parallelIndex,
    };

    // A CI worker that can pause says so as its stream opens.
    if (scenario.pausable) await postLivePauses(liveWorker, true);
    while (!cutShort()) {
      const test = tests[queueIndex++];
      if (!test) return;
      if (test.attempts[0]?.status === 'skipped') {
        await postSkipped(test, virtualNow);
        completed++;
        skippedCount++;
        hooks.onProgress?.(completed, failedCount, tests.length);
        continue;
      }

      let finalDuration = test.duration;
      // The status each attempt of the test ended with.
      const ended: string[] = [];

      for (let attempt = 0; attempt < test.attempts.length; attempt++) {
        if (attempt > 0 && cutShort()) break;
        const a = test.attempts[attempt]!;
        const attemptDuration = a.duration ?? test.duration;
        const startedAt = virtualNow;
        testRunning.add(workerIndex);

        await postEvents([
          {
            type: 'begin',
            title: test.title,
            location: test.location,
            // The attempt beginning, and the retries allowed: 2, or as many as the test plans.
            retries: attempt,
            maxRetries: Math.max(2, test.attempts.length - 1),
            repeatEachIndex: 0,
            workerIndex,
            parallelIndex,
            shardIndex: shardOverride?.shardIndex ?? null,
            startedAt,
            browser: test.browser ?? null,
            suitePath: test.suitePath ?? null,
            suiteConfig: test.suiteConfig ?? null,
            tags: test.tags,
            locks: test.locks,
            testMeta: test.testMeta,
          },
        ]);

        // Stream a few of the test's steps live (transient SSE events, like the
        // real reporter) so the demo run page shows the in-row live step readout:
        // a story's test streams each of its authored steps, the call it fails on
        // last, any other test its first three. Wait steps are the least interesting
        // to watch; the persisted stepEvents still carry them for the timeline.
        const liveSteps = (test.steps ?? [])
          .filter((s) => s.category !== 'wait')
          .slice(0, test.relativeTimes ? undefined : 3);

        // The worker says the call its test is in to the views of it, and the page at each call Inspect has from the
        // demo's recorded trace; a test the trace holds no page of says so as it begins.
        if (!demoTestHasPages(liveSteps)) {
          say({ type: 'snapshot', ...liveWorker, refused: DEMO_NO_PAGES, test: test.title });
        }
        let pages = 0;
        // The attempt's calls and pages are its own: a view that follows the lane takes each attempt's afresh.
        const attemptKey = String(++attemptsRun);

        let attemptRemaining = attemptDuration;
        let stepCursor = virtualNow;
        // End the test at a pause: the attempt fails there, naming who ended it.
        let endedAtStop: string | null = null;
        if (liveSteps.length === 0) {
          await sleep(attemptDuration / scenario.speed);
          virtualNow += attemptDuration;
        } else {
          for (const [n, s] of liveSteps.entries()) {
            // A Pause a controller asked stops the test before this call, while a view shows its worker in full; else
            // it is dropped.
            if (pauseAsked.delete(workerIndex)) {
              if (!demoWatchShows(runId, liveWorker) || cutShort()) {
                await dropPause(liveWorker, DROPPED.left);
              } else {
                const at = parseLocation(s.location ?? test.location);
                const call = s.subtitle ? `${s.title} ${s.subtitle}` : s.title;
                const stop = {
                  reason: 'pause',
                  call: { title: call, file: at.filePath, line: at.line },
                  test: test.title,
                  until: Date.now() + DEMO_HOLD_MS,
                };
                const ended = await pauseTest(liveWorker, stop, DEMO_HOLD_MS);
                if (ended.how === 'end') {
                  endedAtStop = ended.by ? `Ended from Piwi by ${ended.by}` : 'Ended from Piwi';
                  break;
                }
              }
            }
            const seg = Math.min(Math.max(s.duration, 1), attemptRemaining);
            const callId = demoCallId(s, n, attemptKey);
            const logCall = (status: LiveCallLog['status'], ms: number, error: string | null = null) =>
              say({
                type: 'call-log',
                ...liveWorker,
                log: demoCallLog(s, { id: callId, testLocation: test.location, status, ms, error }),
                test: test.title,
              });
            const sendPage = (phase: DemoTracePhase) => {
              const at = { call: callId, testLocation: test.location, phase, index: pages, at: virtualNow };
              const notice = demoSnapshotNotice(liveWorker, test.title, s, at);
              if (!notice) return;
              pages++;
              say(notice);
            };
            await postEvents([
              {
                type: 'step-begin',
                title: s.title,
                subtitle: s.subtitle ?? null,
                location: test.location,
                stepCategory: liveCategory(s),
                parentTitle: test.title,
                workerIndex,
                shardIndex: shardOverride?.shardIndex ?? null,
                startedAt: stepCursor,
              },
            ]);
            sendPage('before');
            logCall('running', 0);
            await sleep(seg / scenario.speed);
            virtualNow += seg;
            attemptRemaining -= seg;
            // A hanging attempt waits on its last live step, its heartbeat telling the time; a stopped one stands
            // stopped there, told as its reporter tells it.
            let hung = 0;
            const holdMs = a.hangMs ?? a.stopMs ?? 0;
            const of = {
              title: test.title,
              suitePath: test.suitePath ?? null,
              location: test.location,
              retries: attempt,
              workerIndex,
              parallelIndex,
              shardIndex: shardOverride?.shardIndex ?? null,
              browser: test.browser ?? null,
            };
            if (holdMs && s === liveSteps[liveSteps.length - 1]) {
              if (a.stopMs) {
                const at = parseLocation(s.location ?? test.location);
                const stop = {
                  reason: 'breakpoint',
                  title: s.subtitle ? `${s.title} ${s.subtitle}` : s.title,
                  file: at.filePath,
                  line: at.line,
                  bar: true,
                  // The page reads how long it has stood against its own clock.
                  since: Date.now(),
                  pausedMs: 0,
                };
                await postEvents([{ type: 'test-stopped', ...of, stop }]);
                // The test stands stopped between two calls: the one before the stop ended.
                logCall('passed', seg);
              }
              while (hung < holdMs && !ctl.stopped) {
                const tick = Math.min(HANG_TICK_MS, holdMs - hung);
                await sleep(tick / scenario.speed);
                virtualNow += tick;
                hung += tick;
                await postHeartbeat(virtualNow);
                // A hanging call keeps logging its retries; at a breakpoint no call runs.
                if (!a.stopMs) logCall('running', seg + hung);
              }
              if (a.stopMs) await postEvents([{ type: 'test-resumed', ...of, pausedMs: hung }]);
              attemptRemaining -= hung;
              // A stop ends the wait, and the attempt with it.
              if (ctl.stopped) {
                attemptRemaining = 0;
                break;
              }
            }
            await postEvents([
              {
                type: 'step-end',
                title: s.title,
                subtitle: s.subtitle ?? null,
                location: test.location,
                status: 'passed',
                duration: seg + hung,
                stepCategory: liveCategory(s),
                parentTitle: test.title,
                workerIndex,
                shardIndex: shardOverride?.shardIndex ?? null,
                startedAt: stepCursor,
              },
            ]);
            // The call the attempt fails on ends with its error, any other passes.
            const failed = !!s.failed && a.status === 'failed' && !cutShort();
            logCall(failed ? 'failed' : 'passed', seg + hung, failed ? (a.error ?? null) : null);
            sendPage('after');
            stepCursor += seg;
            if (attemptRemaining <= 0) break;
          }
          if (attemptRemaining > 0 && !endedAtStop) {
            await sleep(attemptRemaining / scenario.speed);
            virtualNow += attemptRemaining;
          }
        }

        // A CI test's failure held for the people who may control the run: its worker says so, then waits.
        if (a.heldMs && a.status === 'failed' && !cutShort() && !endedAtStop) {
          const failedAt = parseLocation(liveSteps.find((s) => s.failed)?.location ?? test.location);
          const said = (a.error ?? 'failed').split('\n').find((line) => line.trim()) ?? 'failed';
          const stop = {
            reason: 'held',
            call: { title: `Failed: ${said.trim().slice(0, 300)}`, file: failedAt.filePath, line: failedAt.line },
            test: test.title,
            until: Date.now() + a.heldMs,
          };
          await holdFailure(liveWorker, stop, a.heldMs);
        }

        // A Pause no call of the attempt took is dropped as it ends, its hold included.
        testRunning.delete(workerIndex);
        if (pauseAsked.delete(workerIndex)) await dropPause(liveWorker, DROPPED.ended);

        const stamped = test.relativeTimes
          ? stampAttemptTimes(test, a, startedAt)
          : {
              steps: test.steps,
              consoleLogs: a.consoleLogs,
              dialogs: a.dialogs,
              networkRequests: test.networkRequests,
            };

        // An attempt still running when the run was cut short ends interrupted, after the time it ran; one ended at a
        // pause fails there.
        const status = cutShort() ? 'interrupted' : endedAtStop ? 'failed' : a.status;
        const ranMs = status === 'interrupted' || endedAtStop ? virtualNow - startedAt : attemptDuration;
        ended.push(status);

        await postEvents([
          {
            type: 'complete',
            title: test.title,
            location: test.location,
            status,
            duration: ranMs,
            // The effective per-test timeout the real reporter always sends
            // (Playwright's default unless a test overrides it).
            timeout: 30000,
            error: status === 'interrupted' ? null : (endedAtStop ?? a.error ?? null),
            retries: attempt,
            repeatEachIndex: 0,
            attempts: test.attempts.slice(0, attempt + 1).map((att, i) => ({
              retry: i,
              status: ended[i],
              duration: i === attempt ? ranMs : (att.duration ?? test.duration),
              startedAt: startedAt - (attempt - i) * (test.duration + WORKER_GAP_MS),
            })),
            steps: stamped.steps,
            // Remap 0-based step event offsets to absolute epoch ms anchored to
            // this test's actual startedAt, so each test's segments appear in
            // the correct position on the WorkersTimeline.
            stepEvents: test.stepEvents
              ? test.stepEvents.map((e) => ({ ...e, startedAt: startedAt + (e.startedAt as number) }))
              : null,
            slowestStep: test.slowestStep,
            slowestStepDuration: test.slowestStepDuration,
            wastedTimeMs: test.wastedTimeMs ?? null,
            networkRequests: stamped.networkRequests,
            webVitals: test.webVitals,
            pageState: test.pageState ?? null,
            locatorPages: test.steps?.length ? buildLocatorPages(test.title, test.origin, test.modelStop) : null,
            // AI steps run as steps: a test that ran none used none.
            aiUsage: test.steps.length ? ((await buildAiUsage({ file: test.file, title: test.title })) ?? null) : null,
            tags: test.tags,
            locks: test.locks,
            testMeta: test.testMeta,
            consoleLogs: stamped.consoleLogs ?? null,
            dialogs: stamped.dialogs ?? null,
            ariaSnapshot: a.ariaSnapshot ?? null,
            testSource: a.testSource ?? null,
            testSourceFrames: a.testSourceFrames ?? null,
            stdout: a.stdout ?? null,
            stderr: a.stderr ?? null,
            browser: test.browser ?? null,
            workerIndex,
            parallelIndex,
            shardIndex: shardOverride?.shardIndex ?? null,
            startedAt,
            suitePath: test.suitePath ?? null,
            suiteConfig: test.suiteConfig ?? null,
            testAnnotations: a.testAnnotations ?? null,
            resources: executionResources(ranMs, ranInWorker),
          },
        ]);
        say({
          type: 'test-ended',
          ...liveWorker,
          outcome: { test: test.title, status: status as LiveTestOutcome['status'], ms: ranMs },
        });

        ranInWorker++;
        const spans = testsByWorker.get(workerIndex) ?? [];
        spans.push([startedAt, startedAt + attemptDuration]);
        testsByWorker.set(workerIndex, spans);
        virtualNow += WORKER_GAP_MS;
        virtualEnd = Math.max(virtualEnd, virtualNow);
        finalDuration = ranMs;
        postLiveResources();
        if (status === 'interrupted') break;
      }

      const finalStatus = ended[ended.length - 1]!;
      if (finalStatus === 'interrupted') {
        // In no outcome: counted in the run's total only.
        interruptedCount++;
        return;
      }
      completed++;
      durations.push(finalDuration);
      if (finalStatus === 'failed') {
        failedCount++;
      } else if (isFlakyResult(finalStatus, ended.slice(0, -1))) {
        flakyCount++;
      }
      virtualEnd = Math.max(virtualEnd, virtualNow);
      hooks.onProgress?.(completed, failedCount, tests.length);
    }
  }

  try {
    await Promise.all(
      Array.from({ length: scenario.workers }, (_, i) => workerLoop(i + (shardOverride?.workerOffset ?? 0), i)),
    );
  } finally {
    unhearControl();
    // Each CI worker that could pause is forgotten as the run's workers end.
    if (scenario.pausable) {
      for (let i = 0; i < scenario.workers; i++) {
        const worker = { shard: shardOverride?.shardIndex ?? null, worker: i + (shardOverride?.workerOffset ?? 0) };
        await postLivePauses({ ...worker, slot: i }, false);
      }
    }
  }

  const interrupted = ctl.stopped || completed < tests.length;
  const status = interrupted ? 'interrupted' : failedCount > 0 ? 'failed' : 'passed';
  // A run cut short by its failure budget, which Playwright reports outside any test and the reporter sends as the
  // run's error. A run stopped from the banner is a plain interruption, whatever failed before.
  const stoppedOnFailures = interrupted && !ctl.stopped && failedCount >= maxFailures;

  // The real reporter materializes tests that never ran (maxFailures, CI kill)
  // as `didnotrun` complete events so the run page shows what was planned but
  // never executed — mirror that before finishing the run.
  if (interrupted) {
    // A run stopped for any other reason than its failure budget (a CI kill, the banner's Stop) is a plain interruption.
    const unrunReason = stoppedOnFailures ? 'max-failures' : 'interrupted';
    const unrunTests = tests.slice(queueIndex);
    for (const t of unrunTests) {
      await postEvents([
        {
          type: 'complete',
          title: t.title,
          location: t.location,
          status: 'didnotrun',
          duration: 0,
          timeout: 30000,
          retries: 0,
          repeatEachIndex: 0,
          workerIndex: null,
          shardIndex: shardOverride?.shardIndex ?? null,
          startedAt: null,
          browser: t.browser ?? null,
          suitePath: t.suitePath ?? null,
          suiteConfig: t.suiteConfig ?? null,
          tags: t.tags,
          locks: t.locks,
          testMeta: t.testMeta,
          didNotRunReason: unrunReason,
        },
      ]);
    }
  }

  await $fetch(`/api/test-runs/${runId}/finish`, {
    method: 'POST',
    body: {
      streamToken,
      status,
      startTime: startTime.toISOString(),
      duration: virtualEnd - virtualStart + GLOBAL_TEARDOWN_MS,
      setupSteps: demoRunPhases({
        startMs: virtualStart,
        setupMs: GLOBAL_SETUP_MS,
        testsEndMs: virtualEnd,
        endMs: virtualEnd + GLOBAL_TEARDOWN_MS,
        testsFailed: failedCount > 0,
        shardIndex: shardOverride?.shardIndex ?? null,
      }),
      totalTests: tests.length,
      passedTests: completed - failedCount - skippedCount,
      failedTests: failedCount,
      skippedTests: skippedCount,
      // Tests that never ran because the run was cut short (interrupted/maxFailures); the interrupted
      // ones count in the total only.
      didNotRunTests: tests.length - completed - interruptedCount,
      flakyTests: flakyCount,
      durations,
      ...(stoppedOnFailures
        ? {
            runErrors: [
              {
                message: `\u001b[31mTesting stopped early after ${failedCount} maximum allowed failures.\u001b[39m`,
                stack: null,
                location: null,
              },
            ],
          }
        : {}),
      metadata,
      playwrightVersion: scenario.playwrightVersion ?? DEMO_PLAYWRIGHT_VERSION,
      reporterVersion: DEMO_PIWI_VERSION,
      ...(shardOverride
        ? {
            shardIndex: shardOverride.shardIndex,
            shardTotal: shardOverride.shardTotal,
            split: { kind: 'playwright', reason: 'balanceShards is off' },
          }
        : {}),
      ...(scenario.resources ? { resourceReport: resourceReport() } : {}),
      // Every snapshot rides on `/finish`: the runner again, then each project's browser.
      environments: [
        demoCiRunner({ shardIndex: shardOverride?.shardIndex ?? null }),
        ...[
          ...new Map(
            runTests
              .filter((t) => typeof t.browser?.projectName === 'string')
              .map((t) => [t.browser!.projectName as string, (t.browser!.browserName as string | undefined) ?? null]),
          ),
        ].map(([project, browserName]) =>
          demoBrowser({ project, browserName, shardIndex: shardOverride?.shardIndex ?? null }),
        ),
      ],
    },
  });

  hooks.onFinished?.(runId, status);
  return { runId, status };
}

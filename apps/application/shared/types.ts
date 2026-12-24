import type { LocatorSnapshot } from './locator-healing.types';
import type {
  BrowserConfig,
  FilterDetails,
  SuiteConfigEntry,
  TestAnnotation,
  TestMetadata,
  TestSourceFrame,
  TestStepEvent,
  TestStepEventHook,
  ProcessRole,
  ResourceVerdict,
  RoleCost,
  RoleUsage,
  RunPhaseName,
  SeriesPoint,
  WireExecutionResources,
  WireLiveResources,
  WireLiveResourcesAnswer,
  WireNetworkRequest,
  WireResourceFinding,
  WireResourceReport,
  WireResourceSpan,
  WireResourceTimeline,
  WireRunError,
  WireRunProfile,
  WireShardSplit,
  WorkerHealth,
  WireEnvironmentSnapshot,
  WireRunnerEnvironment,
  WireBrowserEnvironment,
  WireServerEnvironment,
  EnvironmentKind,
} from '@piwitests/core/wire';

// The wire leaf shapes live in @piwitests/core (shared with the reporter);
// re-export them so `#shared/types` consumers keep importing them from here.
export type {
  WireEnvironmentSnapshot,
  WireRunnerEnvironment,
  WireBrowserEnvironment,
  WireServerEnvironment,
  EnvironmentKind,
  BrowserConfig,
  FilterDetails,
  SuiteConfigEntry,
  TestAnnotation,
  TestMetadata,
  TestSourceFrame,
  TestStepEvent,
  TestStepEventHook,
  ProcessRole,
  ResourceVerdict,
  RoleCost,
  RoleUsage,
  SeriesPoint,
  WireExecutionResources,
  WireLiveResources,
  WireLiveResourcesAnswer,
  WireNetworkRequest,
  WireResourceFinding,
  WireResourceReport,
  WireResourceSpan,
  WireResourceTimeline,
  WireRunError,
  WireRunProfile,
  WorkerHealth,
};

// ── Roles ─────────────────────────────────────────────────────────────────────
// Instance roles, project roles and permissions live in `#shared/permissions`.

// ── Test case payload ─────────────────────────────────────────────────────────
// The JSON shape exchanged between the reporter and the server APIs.
// The reporter uses `location` (combined "file:line:col" string); the server
// parses it into filePath/line/column via parseLocation().

export interface TestCasePayload {
  title: string;
  location: string;
  /**
   * `passed`, `failed`, `timedOut` (stored as `timedout`, see `normalizeTestCaseStatus`), `skipped` for an
   * intentional `test.skip()` / `test.fixme()`, or `didnotrun` for a test that never executed: cut short by
   * `maxFailures`, or skipped after an earlier failure in a `describe.serial` group.
   */
  status: string;
  duration?: number | null;
  /** Effective per-test timeout in ms (`TestCase.timeout`); `0` means unbounded. */
  timeout?: number | null;
  error?: string | null;
  retries?: number | null;
  /**
   * Playwright's `repeatEachIndex`: which `--repeat-each` repetition the result belongs to, each its own test result.
   * Absent from older reporters, read as 0.
   */
  repeatEachIndex?: number | null;
  /** One entry per attempt up to and including this one: `{ retry, status, duration, startedAt }`. */
  attempts?: Array<{ retry: number; status: string; duration: number; startedAt: number | null }> | null;
  steps?: unknown;
  stepEvents?: TestStepEvent[] | null;
  slowestStep?: string | null;
  slowestStepDuration?: number | null;
  wastedTimeMs?: number | null;
  networkRequests?: WireNetworkRequest[] | null;
  webVitals?: unknown;
  pageState?: unknown;
  /** Page inventory: controls and links per visited page (passing runs). */
  pageInventory?: unknown;
  /** The page each locator call ran on (`piwi-locator-pages`): `{ location, locator, origin, page, arrival }[]`. */
  locatorPages?: unknown;
  /** The repository-relative source files the test executed (`piwi-code-reach`), when code reach is on. */
  codeReach?: unknown;
  /**
   * The test's coverage (`@piwitests/core/coverage` `CoverageCapture`): per file and runtime, the functions and
   * lines that ran. Read through `sanitizeCoverage`.
   */
  coverage?: unknown;
  /** What the execution cost its worker and browsers, and what it found and left open (`piwi-resources`). */
  resources?: WireExecutionResources | null;
  /** AI-step usage manifest (`{ entries: string[] }`): committed AI-step artifacts this test replayed. */
  aiUsage?: unknown;
  consoleLogs?: unknown;
  dialogs?: unknown;
  ariaSnapshot?: unknown;
  ariaSnapshotJson?: unknown;
  workerIndex?: number | null;
  /**
   * The worker's lane: Playwright's `parallelIndex`, which a worker Playwright starts again in the same slot keeps
   * (`workerIndex` is new for each worker process). Absent from older reporters (`#shared/worker-lane`).
   */
  parallelIndex?: number | null;
  shardIndex?: number | null;
  startedAt?: number | null;
  browser?: BrowserConfig | null;
  suitePath?: string[] | null;
  suiteConfig?: SuiteConfigEntry[] | null;
  testAnnotations?: TestAnnotation[] | null;
  /** Tags declared on the test (`TestCase.tags`), normalized with `@` stripped. */
  tags?: string[] | null;
  /** Lock names the execution held (`TestCase._locks`); best effort — none from blob imports. */
  locks?: string[] | null;
  /** Ownership metadata declared via `piwi:` annotations. */
  testMeta?: TestMetadata | null;
  /**
   * The test's external ID (`piwi:id`, or read from the title with the reporter's `externalId.pattern`). `null` when
   * the reporter found none or set it aside as a duplicate; absent from older reporters, in which case the server reads
   * `piwi:id` from `testAnnotations`.
   */
  externalId?: string | null;
  /** The title without its external ID, when the reporter's `externalId.stripFromTitle` is on. `title` stays whole. */
  displayTitle?: string | null;
  /** Per-element locator snapshots with ranked alternatives (transient — not stored as a column). */
  locatorSnapshots?: LocatorSnapshot[] | null;
  /** Source snippet around the failing line of the spec file (captured on failure only). */
  testSource?: string | null;
  /** In-project call-stack frames (innermost first): the failing line + its callers. */
  testSourceFrames?: TestSourceFrame[] | null;
  /**
   * Why a `didnotrun` case never executed
   * (`previous-failure`/`dependency-failure`/`global-timeout`/`max-failures`/`interrupted`).
   */
  didNotRunReason?: string | null;
  /** Playwright's `TestCase.expectedStatus`: `failed` for a `test.fail()` test. */
  expectedStatus?: string | null;
  /** For a `previous-failure` or `dependency-failure` case, the location of the failing test that blocked it. */
  blockedBy?: string | null;
  /** What the attempt wrote to stdout, bounded and with its secrets hidden (`@piwitests/core/test-output`). */
  stdout?: string | null;
  /** What the attempt wrote to stderr, bounded and with its secrets hidden (`@piwitests/core/test-output`). */
  stderr?: string | null;
}

// ── Submit (JSON) payload ─────────────────────────────────────────────────────

/** Who asked for a run to be kept forever: a person, the reporter at ingest, or a release marker. */
export type KeepSource = 'user' | 'reporter' | 'marker';

export interface TestRunSubmitPayload {
  projectName: string;
  projectDescription?: string;
  status: string;
  startTime: string;
  duration?: number;
  totalTests?: number;
  passedTests?: number;
  failedTests?: number;
  /** Timed-out tests; folded into `failedTests` by the server (no separate column). */
  timedOutTests?: number;
  skippedTests?: number;
  didNotRunTests?: number;
  environment?: string | null;
  label?: string | null;
  /** Keep the run forever: retention never deletes it. */
  keep?: boolean;
  metadata?: Record<string, unknown> | null;
  instanceId?: string | null;
  playwrightVersion?: string;
  reporterVersion?: string;
  testCases?: TestCasePayload[];
  shardIndex?: number;
  shardTotal?: number;
  /** How this shard of a sharded run was split; checked against the other shards' when the run settles. */
  split?: WireShardSplit | null;
  isFullRun?: boolean;
  filterDetails?: FilterDetails | null;
  /** The run's resource findings and what it cost its machine, measured by the reporter. */
  resourceReport?: WireResourceReport | null;
  /** The steps outside any test for the run timeline, as `/finish` takes them. */
  setupSteps?: TestRunFinishPayload['setupSteps'];
  /** The errors Playwright reported outside any test, as `/finish` takes them. */
  runErrors?: WireRunError[];
  /** Where the run executed: the runner, each project's browser, each server under test (`environment-snapshots`). */
  environments?: WireEnvironmentSnapshot[];
  /**
   * An id the client generates once for these results and sends with every attempt to deliver them: a delivery
   * repeating a key the project already took answers with the run it went to and stores nothing.
   */
  deliveryKey?: string;
  /**
   * The run this batch delivery replaces: the one the reporter streamed before it fell back, with that run's stream
   * token, which the delivery cancels while it has not settled (a `finalizing` one too) or once it was interrupted; or
   * the one its global setup registered and that never began, with that run's setup token (`cancelReplacedRun`).
   */
  replacesRun?: { runId: number; streamToken: string } | { runId: number; setupToken: string };
}

// ── Streaming event payload ───────────────────────────────────────────────────

export interface StreamEventPayload {
  type: 'begin' | 'complete' | 'step-begin' | 'step-end' | 'test-stopped' | 'test-resumed';
  /** On a `test-stopped` event: the stop the attempt stands at (`TestStop`, `@piwitests/core/wire`). */
  stop?: unknown;
  /** On a `test-resumed` event: how long the attempt has stood stopped in all, in ms. */
  pausedMs?: number | null;
  title: string;
  location: string;
  status?: string;
  duration?: number | null;
  /** Effective per-test timeout in ms (`TestCase.timeout`); `0` means unbounded. */
  timeout?: number | null;
  error?: string | null;
  retries?: number | null;
  /** On a `begin` event: the retries the test is allowed. */
  maxRetries?: number | null;
  /**
   * Playwright's `repeatEachIndex`: which `--repeat-each` repetition the result belongs to, each its own test result.
   * Absent from older reporters, read as 0.
   */
  repeatEachIndex?: number | null;
  /** One entry per attempt up to and including this one: `{ retry, status, duration, startedAt }`. */
  attempts?: Array<{ retry: number; status: string; duration: number; startedAt: number | null }> | null;
  workerIndex?: number | null;
  /**
   * The worker's lane: Playwright's `parallelIndex`, which a worker Playwright starts again in the same slot keeps
   * (`workerIndex` is new for each worker process). Absent from older reporters (`#shared/worker-lane`).
   */
  parallelIndex?: number | null;
  shardIndex?: number | null;
  startedAt?: number | null;
  steps?: unknown;
  stepEvents?: TestStepEvent[] | null;
  stepCategory?: string | null;
  /** Step target for a `step-begin`/`step-end` event (rendered locator or URL). */
  subtitle?: string | null;
  parentTitle?: string | null;
  slowestStep?: string | null;
  slowestStepDuration?: number | null;
  wastedTimeMs?: number | null;
  networkRequests?: WireNetworkRequest[] | null;
  webVitals?: unknown;
  pageState?: unknown;
  pageInventory?: unknown;
  locatorPages?: unknown;
  codeReach?: unknown;
  coverage?: unknown;
  resources?: WireExecutionResources | null;
  aiUsage?: unknown;
  consoleLogs?: unknown;
  dialogs?: unknown;
  ariaSnapshot?: unknown;
  ariaSnapshotJson?: unknown;
  browser?: BrowserConfig | null;
  suitePath?: string[] | null;
  suiteConfig?: SuiteConfigEntry[] | null;
  testAnnotations?: TestAnnotation[] | null;
  tags?: string[] | null;
  locks?: string[] | null;
  testMeta?: TestMetadata | null;
  /**
   * The test's external ID (`piwi:id`, or read from the title with the reporter's `externalId.pattern`). `null` when
   * the reporter found none or set it aside as a duplicate; absent from older reporters, in which case the server reads
   * `piwi:id` from `testAnnotations`.
   */
  externalId?: string | null;
  /** The title without its external ID, when the reporter's `externalId.stripFromTitle` is on. `title` stays whole. */
  displayTitle?: string | null;
  locatorSnapshots?: LocatorSnapshot[] | null;
  /** Source snippet around the failing line of the spec file (captured on failure only). */
  testSource?: string | null;
  /** In-project call-stack frames (innermost first): the failing line + its callers. */
  testSourceFrames?: TestSourceFrame[] | null;
  /**
   * Why a `didnotrun` case never executed
   * (`previous-failure`/`dependency-failure`/`global-timeout`/`max-failures`/`interrupted`).
   */
  didNotRunReason?: string | null;
  /** Playwright's `TestCase.expectedStatus`: `failed` for a `test.fail()` test. */
  expectedStatus?: string | null;
  /** For a `previous-failure` or `dependency-failure` case, the location of the failing test that blocked it. */
  blockedBy?: string | null;
  /** What the attempt wrote to stdout, bounded and with its secrets hidden (`@piwitests/core/test-output`). */
  stdout?: string | null;
  /** What the attempt wrote to stderr, bounded and with its secrets hidden (`@piwitests/core/test-output`). */
  stderr?: string | null;
}

// ── Finish payload ────────────────────────────────────────────────────────────

export interface TestRunFinishPayload {
  streamToken: string | null;
  status: string;
  /** When the reporter's run started: a shard's span in a sharded run starts there. */
  startTime?: string;
  duration: number;
  totalTests: number;
  passedTests: number;
  failedTests: number;
  /** Timed-out tests; folded into `failedTests` by the server (no separate column). */
  timedOutTests?: number;
  skippedTests: number;
  didNotRunTests?: number;
  flakyTests: number;
  durations: number[];
  /** Trace/report uploads are still in flight — the run enters `finalizing` instead of completing. */
  hasPendingUploads?: boolean;
  /** The steps outside any test for the run timeline: the run's phases, the steps `piwiStep` names, suite-level hooks. */
  setupSteps?: Array<{
    title: string;
    /** `phase` for a phase of the run, `step` for a step `piwiStep` names, else the Playwright step's category. */
    category: string;
    startedAt: number;
    duration: number;
    status: string;
    location?: string | null;
    workerIndex?: number | null;
    /** The phase itself, or the one a named step ran in. */
    phase?: RunPhaseName;
    /** The shard whose Playwright process ran it. */
    shardIndex?: number | null;
  }>;
  label?: string | null;
  /** Keep the run forever: retention never deletes it. */
  keep?: boolean;
  metadata?: Record<string, unknown>;
  playwrightVersion?: string;
  reporterVersion?: string;
  shardIndex?: number;
  shardTotal?: number;
  /** How this shard of a sharded run was split; checked against the other shards' when the run settles. */
  split?: WireShardSplit | null;
  isFullRun?: boolean;
  filterDetails?: FilterDetails | null;
  /** The run's resource findings and what it cost its machine, measured by the reporter (per shard). */
  resourceReport?: WireResourceReport | null;
  /**
   * The errors Playwright reported outside any test (a global setup that threw, a spec that did not load, a worker's
   * teardown), read through `sanitizeRunErrors`; a sharded run adds each shard's to the others'.
   */
  runErrors?: WireRunError[];
  /** Where the shard executed: its runner, each project's browser, each server under test. */
  environments?: WireEnvironmentSnapshot[];
}

// ── Setup / start payload ─────────────────────────────────────────────────────

export interface TestRunStartPayload {
  projectName: string;
  projectDescription?: string;
  startTime?: string;
  environment?: string | null;
  label?: string | null;
  /** Keep the run forever: retention never deletes it. */
  keep?: boolean;
  metadata?: Record<string, unknown>;
  instanceId?: string;
  playwrightVersion?: string;
  reporterVersion?: string;
  shardIndex?: number;
  shardTotal?: number;
  isFullRun?: boolean;
  filterDetails?: FilterDetails | null;
  /** The runner's environment snapshot, sent by `/start` and `/begin`. */
  environments?: WireEnvironmentSnapshot[];
}

// ── Declared surface manifest (Test Map) ──────────────────────────────────────
//
// The declared-surface contract: what the application says it exposes, ahead of
// any test reaching it. Three ramps produce it — the instrumentation package's
// `/__piwi/manifest`, a committed `piwi.manifest.json` next to the Playwright
// config, and a project's OpenAPI URL fetched server-side. All three reduce to
// this one shape, uploaded through `PUT /api/projects/:id/surface/manifest` and
// turned into `route`/`page` graph nodes with origin `manifest` or `openapi`.

/** A declared route: its method, path pattern, handler file and documented codes. */
export interface ManifestRoute {
  /** HTTP method, upper-cased on ingest. */
  method: string;
  /** Path pattern, e.g. `/api/orders/:id`. */
  pattern: string;
  /** Handler source file, when the instrumentation knows it. */
  handler?: string | null;
  /** The 1-based line the handler's body starts at in that file, when the instrumentation knows it. */
  line?: number | null;
  /** Documented response status codes (from OpenAPI), used to strengthen success-only. */
  responses?: number[];
}

/** A declared page: its path pattern and an optional display name. */
export interface ManifestPage {
  /** Path pattern, e.g. `/orders/:id`. */
  pattern: string;
  name?: string | null;
}

/** The declared surface of an application: its routes and pages. */
export interface AppManifest {
  routes?: ManifestRoute[];
  pages?: ManifestPage[];
}

/** Where a declared manifest came from — it decides the graph node origin. */
export type ManifestSource = 'instrumentation' | 'committed' | 'openapi';

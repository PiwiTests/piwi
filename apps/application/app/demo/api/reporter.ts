/**
 * Client-side implementations of the reporter streaming endpoints for demo mode.
 *
 * These mirror the server handlers in server/api/test-runs/ (setup, begin,
 * events, finish) so the demo can replay the exact protocol a Piwi reporter
 * speaks while a Playwright run executes. They run inside the service worker
 * against the in-browser SQLite database and publish the same lifecycle
 * events as the server's runEventBus, transported over a BroadcastChannel
 * (see app/demo/run-events.ts).
 */

import { resolveBrowserName } from '#shared/browser-name';
import { eq, and, or, sql, inArray } from 'drizzle-orm';
import { DEMO_SIMULATOR_INSTANCE_ID, liveSimulatorPages, simulatorPageOf } from '../simulator-instance';
import { getDemoDb } from '../db.client';
import {
  checkDemoStuckTests,
  demoRunningCase,
  forgetDemoRun,
  noteDemoBegin,
  noteDemoComplete,
  noteDemoSteps,
} from './stuck-tests';
import { publishDemoGlobalEvent, publishDemoRunEvent, publishDemoRunProgress } from '../run-events';
import {
  projects,
  testRuns,
  testCases,
  testRunsCases,
  testSuites,
  networkRequests,
} from '~~/server/database/schema.sqlite';
import { mapWireCaseToRunCase } from '~~/server/utils/map-wire-case';
import { wireCaseProblem } from '~~/server/utils/wire-case-problem';
import { mapStepEventsToRunEvents } from '~~/server/utils/map-step-events';
import { testBeginData, testCompletedData, testStopRunEvent } from '~~/server/utils/live-case-events';
import {
  buildNetworkRequestItems,
  buildNetworkRequestInsertValues,
  type NetworkRequestBuilder,
} from '~~/server/utils/network-request-helpers';
import {
  matchInsertedRunCases,
  resolveRepeatEachIndex,
  uncountClustersOfSkippedRows,
} from '~~/server/utils/inserted-run-cases';
import { upsertLocatorSnapshots } from '~~/server/utils/locator-healing';
import { executionCreatedAt, type PersistRunCasesOptions } from '~~/server/utils/persist-options';
import { carryIngestHealth, reportedNotKept, withIngestHealth } from '#shared/ingest-health';
import { carryExternalIdDuplicates } from '#shared/external-id-duplicates';
import { carryTagsTruncated, withShardTagsTruncated } from '#shared/tags-truncated';
import { recordIngestHealth, storedDrops, type ExecutionDrops } from '~~/server/utils/ingest-health';
import {
  displayTitleOf,
  externalIdOf,
  loadTestCaseIndex,
  recordExternalIdDuplicates,
  resolveTestCases,
  type TestCaseClaim,
} from '~~/server/utils/test-case-match';
import { syncTestCaseMetadata, type CaseMetaSnapshot } from '~~/server/utils/test-case-metadata-sync';
import { upsertLocatorUsages, type LocatorUsageCase } from '~~/server/utils/locator-usages';
import { sanitizeLocatorPages } from '~~/server/utils/locator-pages';
import { sanitizeCodeReach, upsertCodeReach, type CodeReachCase } from '~~/server/utils/code-reach';
import {
  codeReachOfCoverage,
  coveragePayloadContent,
  upsertCoverageFragments,
  upsertTestCoverage,
  type TestCoverageCase,
} from '~~/server/utils/coverage';
import { sanitizeCoverage, type CoverageCapture } from '@piwitests/core/coverage';
import { hideTypedText } from '@piwitests/core/mask';
import { sanitizeTestOutput } from '@piwitests/core/test-output';
import { upsertCasePayloads } from '~~/server/utils/case-payloads';
import { saveBatchSteps } from '~~/server/utils/execution-steps';
import { int32, int64, storableRunCase, storableRunErrors } from '~~/server/utils/storable-values';
import { finishedRunDuration, runDurationProblem } from '~~/server/utils/run-duration';
import { workerLane } from '#shared/worker-lane';
import { resolveRunBranch } from '~~/server/utils/run-branch';
import { isEligibleRun, runCommit, runOrigin } from '#shared/run-eligibility';
import { applyReporterKeep } from '#shared/handlers/run-keep';
import type { LocatorSnapshot } from '#shared/locator-healing.types';
import {
  capArray,
  capSteps,
  countDroppedSteps,
  countDroppedConsoleEntries,
  capConsoleLogs,
  capErrorText,
  hiddenErrorText,
  hiddenStepEventErrors,
  capSourceFrames,
  capText,
  sanitizeAiUsage,
  sanitizeMetadata,
  sanitizeWebVitals,
  sanitizeConsoleLogs,
  sanitizeDialogs,
  sanitizePageState,
} from '~~/server/utils/sanitize';
import { DEFAULT_INGEST_LIMITS } from '#shared/ingest-limits';
import { computeErrorFingerprint, type ErrorFingerprint } from '#shared/error-fingerprint';
import { isExpectedFailurePassed, resolveExpectedStatus } from '#shared/status-classify';
import { durationStats } from '#shared/utils/stats';
import { countFailedFromTally, sumFailedAndTimedOut } from '#shared/utils/test-counts';
import { computeRunCountsFromRows } from '~~/server/utils/run-counts';
import { syncAutoMarkersForRun, syncEnvironmentMarkersForRun } from '#shared/handlers/markers';
import { recordRunHealth } from '#shared/handlers/run-health';
import { fillAttemptHistories, settleFinalAttempts } from '#shared/handlers/test-case-aggregates';
import { upsertDailyRollup } from '#shared/handlers/analytics/rollups';
import { recordRunResourceFindings } from '#shared/handlers/resource-findings';
import { joinSuitePath, SUITE_PATH_SEP } from '#shared/utils/suites';
import {
  normalizeTestLocks,
  normalizeTestTags,
  parseTestMetadata,
  sanitizeTestMetadata,
} from '@piwitests/core/test-meta';
import {
  cancelInstanceRuns as sharedCancelInstanceRuns,
  assignFailureClusters,
  clusterLabels,
  type PendingCluster,
} from '#shared/handlers/failure-cluster-ops';
import type {
  StreamEventPayload,
  TestRunFinishPayload,
  TestRunStartPayload,
  WireLiveResourcesAnswer,
} from '#shared/types';
import { sanitizeLiveResources } from '#shared/live-resources';
import { demoHttpError } from './http-error';
import { linkDemoDeclaredIssues } from './integrations';
import { sanitizeExecutionResources, sanitizeResourceReport } from '#shared/resource-report';
import { saveResourceReportPart } from '#shared/handlers/resource-reports';
import { saveEnvironmentSnapshots } from '#shared/handlers/environment-snapshots';
import {
  readShardDurations,
  readShardSpans,
  recordShardEnd,
  shardedRunStatus,
  shardSpan,
  addSplitCheckError,
  withShardDurations,
} from '~~/server/utils/shard-spans';
import { updateRunMetadata } from '~~/server/utils/run-metadata';
import { runStepColumns } from '~~/server/utils/run-steps';
import { finishedRunMetadata, settleStreamedRun } from '~~/server/utils/settle-streamed-run';
import { recordTagsTruncated } from '~~/server/utils/tags-truncated';
import { publicRunUrl } from '#shared/run-url';
import { resolveRunEnvironment } from '#shared/handlers/environments';

type DemoDb = Awaited<ReturnType<typeof getDemoDb>>;

/** Per-run set of shard tokens (mirrors server's RunEventBus.shardTokens) */
const demoShardTokens = new Map<number, Set<string>>();

function randomToken(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Validate a run's stream token for events/heartbeat/finish, mirroring the
 * server's `validateAndReviveRun`: an `interrupted` run keeps its stream token,
 * and a request carrying it (or a shard token) revives the run to `running`;
 * anything else must be running with a matching token.
 */
async function validateAndReviveDemoRun(
  db: DemoDb,
  testRun: { id: number; status: string; streamToken: string | null },
  bodyStreamToken: string | null | undefined,
  isValidShardToken: boolean,
): Promise<void> {
  const isInterrupted = testRun.status === 'interrupted';

  if (testRun.status !== 'running' && !isInterrupted) {
    throw demoHttpError(409, 'Test run is not in running state');
  }
  if (!bodyStreamToken) {
    throw demoHttpError(403, 'Missing stream token');
  }
  if (testRun.streamToken !== bodyStreamToken && !isValidShardToken) {
    throw demoHttpError(403, 'Invalid stream token');
  }
  if (isInterrupted) {
    await db.update(testRuns).set({ status: 'running', updatedAt: new Date() }).where(eq(testRuns.id, testRun.id));
    testRun.status = 'running';
  }
}

/** Read shard tokens from a run's metadata JSON (mirrors server shard-tokens.ts). */
function readShardTokensFromMeta(metadata: unknown): Set<string> | undefined {
  if (!metadata || typeof metadata !== 'object') return undefined;
  const meta = metadata as Record<string, unknown>;
  const tokens = meta.shardTokens;
  if (!Array.isArray(tokens)) return undefined;
  const strTokens = tokens.filter((t): t is string => typeof t === 'string');
  return strTokens.length > 0 ? new Set(strTokens) : undefined;
}

/** Append a shard token to a run's stored metadata (mirrors server shard-tokens.ts). */
async function persistDemoShardToken(
  db: DemoDb,
  runId: number,
  token: string,
  existingMetadata?: Record<string, unknown> | null,
): Promise<void> {
  let meta: Record<string, unknown>;
  if (existingMetadata) {
    meta = { ...existingMetadata };
  } else {
    const row = await db.select({ metadata: testRuns.metadata }).from(testRuns).where(eq(testRuns.id, runId));
    meta = (row[0]?.metadata as Record<string, unknown>) ?? {};
  }

  const tokens: string[] = Array.isArray(meta.shardTokens) ? [...meta.shardTokens] : [];
  if (tokens.includes(token)) return;
  tokens.push(token);
  meta.shardTokens = tokens;

  await db
    .update(testRuns)
    .set({ metadata: meta, origin: runOrigin(meta), commit: runCommit(meta), updatedAt: new Date() })
    .where(eq(testRuns.id, runId));
}

/** Remove a shard token from a run's stored metadata (mirrors server shard-tokens.ts). */
async function removeStoredDemoShardToken(db: DemoDb, runId: number, token: string): Promise<void> {
  const row = await db.select({ metadata: testRuns.metadata }).from(testRuns).where(eq(testRuns.id, runId));

  const meta = (row[0]?.metadata as Record<string, unknown>) ?? {};
  const tokens: string[] = Array.isArray(meta.shardTokens) ? meta.shardTokens : [];
  const filtered = tokens.filter((t) => t !== token);
  if (filtered.length === tokens.length) return;

  if (filtered.length > 0) {
    meta.shardTokens = filtered;
  } else {
    delete meta.shardTokens;
  }

  await db
    .update(testRuns)
    .set({ metadata: meta, origin: runOrigin(meta), commit: runCommit(meta), updatedAt: new Date() })
    .where(eq(testRuns.id, runId));
}

async function cancelInstanceRuns(
  db: DemoDb,
  projectId: number,
  instanceId: string | null,
  excludeRunId?: number,
  isShardedRun?: boolean,
): Promise<void> {
  const cancelledRuns = await sharedCancelInstanceRuns(db, projectId, instanceId, excludeRunId, isShardedRun);
  for (const run of cancelledRuns) {
    publishDemoGlobalEvent({ type: 'run-cancelled', runId: run.id, projectId: run.projectId, status: 'cancelled' });
    forgetDemoRun(run.id);
  }
}

/** POST /api/test-runs/setup */
/**
 * `scope` is where the acting user holds `run:submit`, with the server's rules
 * (`resolveIngestProject`): an existing project must be in it, and creating
 * one takes it on all projects.
 */
export async function apiSetupTestRun(body: TestRunStartPayload, scope: 'all' | Set<number> = 'all') {
  if (!body?.projectName) {
    throw demoHttpError(400, 'Missing required field: projectName');
  }

  const db = await getDemoDb();

  const existingProjects = await db.select().from(projects).where(eq(projects.name, body.projectName));
  let project = existingProjects[0];

  if (project && scope !== 'all' && !scope.has(project.id)) {
    throw demoHttpError(403, 'No access to this project');
  }
  if (!project && scope !== 'all') {
    throw demoHttpError(403, 'Cannot create a new project — no global access');
  }
  if (!project) {
    const result = await db
      .insert(projects)
      .values({
        name: body.projectName,
        description: body.projectDescription || null,
      })
      .returning();
    project = result[0];
  }

  if (!project) {
    throw new Error('Failed to create or retrieve project');
  }

  const instanceId = body.instanceId || null;
  const shardTotal = body.shardTotal;
  const isSharded = !!(shardTotal && shardTotal > 1);
  // What the reporter already knows of the run (its origin), stored until its `/begin` sends the whole metadata.
  const reportedMetadata = sanitizeMetadata(body.metadata);

  if (isSharded && instanceId) {
    const existingRuns = await db
      .select()
      .from(testRuns)
      .where(
        and(
          eq(testRuns.projectId, project.id),
          eq(testRuns.instanceId, instanceId),
          or(eq(testRuns.status, 'running'), eq(testRuns.status, 'initializing')),
        ),
      );

    const existingShardedRun = existingRuns.find((r) => r.shardTotal === shardTotal);
    if (existingShardedRun) {
      const setupToken = randomToken();
      const tokens = demoShardTokens.get(existingShardedRun.id) ?? new Set();
      tokens.add(setupToken);
      demoShardTokens.set(existingShardedRun.id, tokens);
      await applyReporterKeep(db, existingShardedRun.id, body.keep);
      return {
        success: true,
        runId: existingShardedRun.id,
        runUrl: publicRunUrl(existingShardedRun.id),
        projectId: project.id,
        setupToken,
      };
    }

    await cancelInstanceRuns(db, project.id, instanceId, undefined, true);

    const setupToken = randomToken();
    const metadata: Record<string, unknown> = { ...reportedMetadata, shardTokens: [setupToken] };
    const testRunResult = await db
      .insert(testRuns)
      .values({
        projectId: project.id,
        status: 'initializing',
        startTime: new Date(body.startTime || new Date().toISOString()),
        duration: null,
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        skippedTests: 0,
        ...(await resolveRunEnvironment(db, project.id, body.environment)),
        branch: resolveRunBranch(body.metadata),
        label: body.label || null,
        metadata,
        origin: runOrigin(metadata),
        commit: runCommit(metadata),
        instanceId,
        playwrightVersion: body.playwrightVersion || null,
        reporterVersion: body.reporterVersion || null,
        streamToken: setupToken,
        shardTotal,
        shardIndex: body.shardIndex ?? null,
        shardsFinished: 0,
        isFullRun: body.isFullRun !== false ? 1 : 0,
        filterDetails: body.filterDetails ?? null,
      })
      .returning();

    const testRun = testRunResult[0];
    if (!testRun) throw new Error('Failed to create test run');
    await applyReporterKeep(db, testRun.id, body.keep);
    publishDemoGlobalEvent({ type: 'run-initializing', runId: testRun.id, projectId: project.id });
    return { success: true, runId: testRun.id, runUrl: publicRunUrl(testRun.id), projectId: project.id, setupToken };
  }

  await cancelInstanceRuns(db, project.id, instanceId);

  const setupToken = randomToken();

  const testRunResult = await db
    .insert(testRuns)
    .values({
      projectId: project.id,
      status: 'initializing',
      startTime: new Date(body.startTime || new Date().toISOString()),
      duration: null,
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      skippedTests: 0,
      ...(await resolveRunEnvironment(db, project.id, body.environment)),
      branch: resolveRunBranch(body.metadata),
      label: body.label || null,
      metadata: reportedMetadata,
      origin: runOrigin(reportedMetadata),
      commit: runCommit(reportedMetadata),
      instanceId,
      playwrightVersion: body.playwrightVersion || null,
      reporterVersion: body.reporterVersion || null,
      streamToken: setupToken,
      isFullRun: body.isFullRun !== false ? 1 : 0,
      filterDetails: body.filterDetails ?? null,
    })
    .returning();

  const testRun = testRunResult[0];
  if (!testRun) {
    throw new Error('Failed to create test run');
  }
  await applyReporterKeep(db, testRun.id, body.keep);

  publishDemoGlobalEvent({ type: 'run-initializing', runId: testRun.id, projectId: project.id });

  return { success: true, runId: testRun.id, runUrl: publicRunUrl(testRun.id), projectId: project.id, setupToken };
}

/** POST /api/test-runs/:id/begin */
export async function apiBeginTestRun(
  id: number,
  body: {
    setupToken: string;
    totalTests?: number;
    metadata?: Record<string, unknown> | null;
    playwrightVersion?: string | null;
    reporterVersion?: string | null;
    shardIndex?: number;
    shardTotal?: number;
    isFullRun?: boolean;
    filterDetails?: Record<string, unknown> | null;
    environments?: unknown;
  },
) {
  const db = await getDemoDb();

  const testRunResults = await db.select().from(testRuns).where(eq(testRuns.id, id));
  const testRun = testRunResults[0];

  if (!testRun) throw demoHttpError(404, 'Test run not found');

  const isSharded = !!(testRun.shardTotal && testRun.shardTotal > 1);

  // Parallel worker processes race to /begin on the same run; a running run is
  // tolerated and handed back its existing stream token (server behavior). A
  // sharded run also takes a shard after the stale-run sweep marked it interrupted.
  const canBegin =
    testRun.status === 'initializing' ||
    testRun.status === 'running' ||
    (isSharded && testRun.status === 'interrupted');
  if (!canBegin) {
    throw demoHttpError(409, 'Test run cannot be transitioned to running state');
  }

  // Validate token: main streamToken or shard token
  const shardTokenSet = demoShardTokens.get(id);
  const isValidShardSetupToken = isSharded && shardTokenSet?.has(body.setupToken);
  if (testRun.streamToken !== body.setupToken && !isValidShardSetupToken) {
    throw demoHttpError(403, 'Invalid setup token');
  }
  // A setup token opens one /begin.
  shardTokenSet?.delete(body.setupToken);

  const streamToken = randomToken();

  if (testRun.status === 'initializing') {
    if (isSharded) {
      // A shard's stream token is one of the run's shard tokens, so two shards
      // that begin at once both keep theirs (server behavior).
      const tokens = demoShardTokens.get(id) ?? new Set();
      tokens.add(streamToken);
      demoShardTokens.set(id, tokens);
    }

    await cancelInstanceRuns(db, testRun.projectId, testRun.instanceId, id, isSharded);

    // What the body leaves out keeps the run's value as stored at the write (server behavior).
    const branch = resolveRunBranch(body.metadata);
    const running = {
      status: 'running',
      streamToken,
      totalTests: body.totalTests || 0,
      ...(branch && { branch }),
      ...(body.playwrightVersion && { playwrightVersion: body.playwrightVersion }),
      ...(body.reporterVersion && { reporterVersion: body.reporterVersion }),
      isFullRun: body.isFullRun !== false ? 1 : 0,
      ...(body.filterDetails != null && { filterDetails: body.filterDetails }),
      // The run's last activity is its begin (server behavior).
      updatedAt: new Date(),
    };
    const reported = (stored: Record<string, unknown>) =>
      carryExternalIdDuplicates(carryIngestHealth(sanitizeMetadata(body.metadata || stored), stored), stored);
    if (isSharded || sanitizeMetadata(body.metadata)) {
      // The metadata written is built from the run's as stored at the write (server behavior).
      await updateRunMetadata(
        db,
        id,
        (stored) =>
          isSharded
            ? withShardTagsTruncated(reported(stored), stored, body.metadata)
            : carryTagsTruncated(reported(stored), stored),
        running,
      );
    } else {
      // A begin without metadata leaves the run's as it is (server behavior).
      await db.update(testRuns).set(running).where(eq(testRuns.id, id));
    }

    publishDemoGlobalEvent({ type: 'run-started', runId: testRun.id, projectId: testRun.projectId });
  } else if (isSharded) {
    // Subsequent shard in a sharded run: register the per-shard stream token
    // in memory and in the run's stored metadata (so a service-worker restart
    // mid-run keeps accepting the shard's events), and add the shard's slice
    // of the planned suite to the run's total. What its metadata tells that the
    // run's does not yet (the commit, the branch) joins the run's (server behavior).
    const tokens = demoShardTokens.get(id) ?? new Set();
    tokens.add(streamToken);
    demoShardTokens.set(id, tokens);
    await persistDemoShardToken(db, id, streamToken, testRun.metadata as Record<string, unknown> | null);
    await updateRunMetadata(
      db,
      id,
      (stored) => withShardTagsTruncated({ ...sanitizeMetadata(body.metadata), ...stored }, stored, body.metadata),
      {
        ...(body.totalTests ? { totalTests: sql`${testRuns.totalTests} + ${body.totalTests}` } : {}),
        branch: sql`COALESCE(${testRuns.branch}, ${resolveRunBranch(body.metadata)})`,
      },
    );
  } else {
    // Already running — the caller keeps streaming on the stored token.
    return {
      success: true,
      runId: testRun.id,
      runUrl: publicRunUrl(testRun.id),
      projectId: testRun.projectId,
      streamToken: testRun.streamToken ?? streamToken,
    };
  }

  await saveEnvironmentSnapshots(db, id, body.environments);

  return {
    success: true,
    runId: testRun.id,
    runUrl: publicRunUrl(testRun.id),
    projectId: testRun.projectId,
    streamToken,
  };
}

// ── persistRunCases (mirrors server/utils/persist-run-cases.ts) ────────────

export interface RunCaseInput {
  filePath: string;
  /** Describe blocks wrapping the test; part of a case's identity. */
  suitePath?: string[] | null;
  suiteConfig?: Array<{ mode: string; annotations: Array<{ type: string; description?: string }> }> | null;
  title: string;
  timeout?: number | null;
  wastedTimeMs?: number | null;
  testSource?: string | null;
  testSourceFrames?: unknown;
  testAnnotations?: unknown;
  tags?: unknown;
  locks?: unknown;
  testMeta?: unknown;
  status: string;
  duration?: number | null;
  error?: string | null;
  retries?: number | null;
  repeatEachIndex?: number | null;
  attempts?: unknown;
  line: number | null;
  column: number | null;
  steps?: unknown;
  stepEvents?: unknown;
  slowestStep?: string | null;
  slowestStepDuration?: number | null;
  networkRequests?: unknown;
  webVitals?: unknown;
  pageState?: unknown;
  /** The page each locator call ran on (capture fixtures). */
  locatorPages?: unknown;
  /** The source files the test executed (code reach). */
  codeReach?: unknown;
  /** The test's coverage (`CoverageCapture`). */
  coverage?: unknown;
  /** What the execution cost its worker and browsers (`piwi-resources`). */
  resources?: unknown;
  aiUsage?: unknown;
  consoleLogs?: unknown;
  dialogs?: unknown;
  ariaSnapshot?: string | null;
  ariaSnapshotJson?: string | null;
  workerIndex?: number | null;
  /** The worker's lane (Playwright's `parallelIndex`), stored only as a non-negative integer (server behavior). */
  parallelIndex?: number | null;
  shardIndex?: number | null;
  startedAt?: number | null;
  browser?: unknown;
  locatorSnapshots?: unknown;
  didNotRunReason?: string | null;
  expectedStatus?: string | null;
  blockedBy?: string | null;
  /** What the attempt wrote to stdout, stored through case_payloads (server behavior). */
  stdout?: unknown;
  /** What the attempt wrote to stderr, stored through case_payloads (server behavior). */
  stderr?: unknown;
}

/**
 * Resolve (upsert) all unique suite paths from the batch into `test_suites`,
 * mirroring the server's `resolveSuites` (without its project cache — the demo
 * DB is small enough to query the unique index directly).
 */
async function resolveSuites(db: DemoDb, projectId: number, cases: RunCaseInput[]): Promise<Map<string, number>> {
  type SuiteSpec = { filePath: string; levelPath: string; mode: string; annotations: unknown[] };
  const pending = new Map<string, SuiteSpec>();

  for (const c of cases) {
    const sp = c.suitePath ?? [];
    for (let i = 0; i < sp.length; i++) {
      const levelPath = sp.slice(0, i + 1).join(SUITE_PATH_SEP);
      const key = `${c.filePath}\x00${levelPath}`;
      if (!pending.has(key)) {
        pending.set(key, {
          filePath: c.filePath,
          levelPath,
          mode: c.suiteConfig?.[i]?.mode ?? 'default',
          annotations: c.suiteConfig?.[i]?.annotations ?? [],
        });
      }
    }
  }

  if (pending.size === 0) return new Map();

  const suiteIdMap = new Map<string, number>();
  for (const [key, spec] of pending) {
    const result = await db
      .insert(testSuites)
      .values({
        projectId,
        filePath: spec.filePath,
        suitePath: spec.levelPath,
        mode: spec.mode,
        annotations: spec.annotations as never,
      })
      .onConflictDoUpdate({
        target: [testSuites.projectId, testSuites.filePath, testSuites.suitePath],
        set: { mode: spec.mode, annotations: spec.annotations as never, updatedAt: new Date() },
      })
      .returning({ id: testSuites.id });
    const id = result[0]?.id;
    if (id !== undefined) suiteIdMap.set(key, id);
  }
  return suiteIdMap;
}

export async function persistRunCases(
  db: DemoDb,
  projectId: number,
  testRunId: number,
  input: RunCaseInput[],
  deduplicate?: boolean,
  options: PersistRunCasesOptions = {},
): Promise<
  Array<{
    id: number;
    status: string;
    testCaseId: number;
    inputIndex: number;
    passedAfterFailure: boolean;
    attempts: unknown;
    failureClusterId: number | null;
  }>
> {
  if (input.length === 0) return [];
  const cases = await Promise.all(input.map(storableRunCase));

  const suiteIdMap = await resolveSuites(db, projectId, cases);

  const claims: TestCaseClaim[] = cases.map((c) => {
    const suitePath = joinSuitePath(c.suitePath);
    const externalId = externalIdOf(c);
    return {
      filePath: c.filePath,
      suitePath,
      suiteId: suitePath ? (suiteIdMap.get(`${c.filePath}\x00${suitePath}`) ?? null) : null,
      title: c.title,
      externalId,
      displayTitle: displayTitleOf(c, externalId),
      line: int32(c.line),
    };
  });
  const resolved = await resolveTestCases(db, projectId, testRunId, await loadTestCaseIndex(db, projectId), claims, {
    readOnly: options.keepTestState,
  });

  let existingRunCaseSet: Set<string> | null = null;
  if (deduplicate) {
    const existingRunCases = await db
      .select({
        testCaseId: testRunsCases.testCaseId,
        repeatEachIndex: testRunsCases.repeatEachIndex,
        retries: testRunsCases.retries,
        browserName: testRunsCases.browserName,
      })
      .from(testRunsCases)
      .where(eq(testRunsCases.testRunId, testRunId));
    // Same composite key as the DB unique index (run, case, repeat, retries, browser).
    existingRunCaseSet = new Set(
      existingRunCases.map((r) => `${r.testCaseId}::${r.repeatEachIndex}::${r.retries}::${r.browserName ?? ''}`),
    );
  }

  const runCasesRows: Array<typeof testRunsCases.$inferInsert> = [];
  // Input index of each row in `runCasesRows`, so inserted rows can be mapped
  // back to the batch entry that produced them after the insert.
  const rowInputIndices: number[] = [];
  const networkRequestBuilders: NetworkRequestBuilder[] = [];
  const rowFingerprints: Array<ErrorFingerprint | null> = [];
  const rowDrops: ExecutionDrops[] = [];
  // Each row's capped steps, stored in the steps table once the row is stored; and those of the rows already stored.
  const rowSteps: unknown[] = [];
  const storedSteps: unknown[] = [];
  const pendingClusters = new Map<string, PendingCluster>();
  const perCaseLocators: Array<{
    caseId: number;
    snapshots: LocatorSnapshot[] | null | undefined;
    purge?: boolean;
  }> = [];
  const perCaseUsages: LocatorUsageCase[] = [];
  // The page each locator call ran on, per row: stored through case_payloads,
  // like the server, so a rebuild of the index keeps them.
  const rowLocatorPages: Array<string | null> = [];
  const rowCodeReach: Array<string | null> = [];
  // What each row's attempt wrote to stdout and stderr, stored through case_payloads like the server.
  const rowStdout: Array<string | null> = [];
  const rowStderr: Array<string | null> = [];
  const perCaseReach: CodeReachCase[] = [];
  const rowCoverage: Array<CoverageCapture | null> = [];
  const caseMetaSnapshots = new Map<number, CaseMetaSnapshot>();
  // The rows of the batch already stored, by an earlier request that failed past its insert: settled with the rest.
  const storedRows: Array<{
    testCaseId: number;
    browserName: string | null;
    repeatEachIndex: number;
    retries: number;
    status: string;
    attempts: unknown;
  }> = [];

  for (let i = 0; i < cases.length; i++) {
    const c = cases[i]!;
    // Hidden once for all it is kept as.
    const error = hiddenErrorText(c.error);
    const caseId = resolved.caseIds[i];
    if (caseId === undefined) continue;
    await db.update(testCases).set({ updatedAt: new Date() }).where(eq(testCases.id, caseId));

    // Re-normalize on arrival, like the server — annotations win over a
    // supplied `testMeta` because they are the declared source.
    const tags = normalizeTestTags(c.tags);
    const locks = normalizeTestLocks(c.locks).slice(0, DEFAULT_INGEST_LIMITS.locks);
    const testMeta = parseTestMetadata(c.testAnnotations) ?? sanitizeTestMetadata(c.testMeta);
    caseMetaSnapshots.set(caseId, { tags, locks, meta: testMeta, displayTitle: resolved.displayTitles[i] ?? null });

    if (deduplicate && existingRunCaseSet) {
      const rowKey = `${caseId}::${resolveRepeatEachIndex(c.repeatEachIndex)}::${int32(c.retries) ?? 0}::${resolveBrowserName(c.browser) ?? ''}`;
      if (existingRunCaseSet.has(rowKey)) {
        storedRows.push({
          testCaseId: caseId,
          browserName: resolveBrowserName(c.browser),
          repeatEachIndex: resolveRepeatEachIndex(c.repeatEachIndex),
          retries: int32(c.retries) ?? 0,
          status: c.status,
          attempts: c.attempts,
        });
        storedSteps.push(capSteps(c.steps, DEFAULT_INGEST_LIMITS));
        continue;
      }
    }

    let fingerprint: ErrorFingerprint | null = null;
    const expectedStatus = resolveExpectedStatus(c.expectedStatus, c.testAnnotations);
    if (
      c.error &&
      c.status !== 'passed' &&
      c.status !== 'skipped' &&
      c.status !== 'interrupted' &&
      !isExpectedFailurePassed(c.status, expectedStatus)
    ) {
      // The sample a new cluster keeps, which the fingerprint reads, as the server does.
      const sample = capText(error, DEFAULT_INGEST_LIMITS.sampleErrorChars)!;
      fingerprint = await computeErrorFingerprint(sample);
      const pending = pendingClusters.get(fingerprint.fingerprint);
      if (pending) {
        pending.count++;
      } else {
        pendingClusters.set(fingerprint.fingerprint, { fp: fingerprint, sampleError: sample, count: 1 });
      }
    }
    rowFingerprints.push(fingerprint);

    const cappedSteps = capSteps(c.steps, DEFAULT_INGEST_LIMITS);
    rowDrops.push({
      steps: countDroppedSteps(c.steps, DEFAULT_INGEST_LIMITS),
      consoleEntries: countDroppedConsoleEntries(c.consoleLogs, DEFAULT_INGEST_LIMITS),
    });
    const locatorPages = sanitizeLocatorPages(c.locatorPages);
    rowLocatorPages.push(locatorPages ? JSON.stringify(locatorPages) : null);
    const coverage = sanitizeCoverage(c.coverage);
    rowCoverage.push(coverage);
    const reached = sanitizeCodeReach(c.codeReach);
    rowCodeReach.push(reached ? JSON.stringify(reached) : null);
    rowStdout.push(sanitizeTestOutput(c.stdout));
    rowStderr.push(sanitizeTestOutput(c.stderr));
    if (coverage) perCaseReach.push(...codeReachOfCoverage(caseId, testRunId, coverage));
    else if (reached) perCaseReach.push({ testCaseId: caseId, runId: testRunId, files: reached });
    perCaseUsages.push({
      caseId: caseId,
      browserName: resolveBrowserName(c.browser),
      steps: cappedSteps,
      locatorPages,
      filePath: c.filePath,
      runId: testRunId,
      complete: c.status === 'passed' && Array.isArray(c.steps) && c.steps.length <= DEFAULT_INGEST_LIMITS.steps,
    });

    if (Array.isArray(c.locatorSnapshots) && c.locatorSnapshots.length)
      perCaseLocators.push({
        caseId: caseId,
        snapshots: c.locatorSnapshots as LocatorSnapshot[],
        purge: c.status === 'passed',
      });

    runCasesRows.push({
      testRunId,
      testCaseId: caseId,
      status: c.status,
      duration: int32(c.duration),
      error: capErrorText(error, DEFAULT_INGEST_LIMITS.errorChars),
      retries: int32(c.retries) ?? 0,
      repeatEachIndex: resolveRepeatEachIndex(c.repeatEachIndex),
      attempts: capArray(c.attempts, 30),
      line: int32(c.line),
      column: int32(c.column),
      stepEvents: hiddenStepEventErrors(capArray(c.stepEvents, DEFAULT_INGEST_LIMITS.stepEvents)),
      slowestStep: typeof c.slowestStep === 'string' ? hideTypedText(c.slowestStep) : null,
      slowestStepDuration: int32(c.slowestStepDuration),
      webVitals: sanitizeWebVitals(c.webVitals as Record<string, unknown> | null | undefined) ?? null,
      pageState: sanitizePageState(c.pageState),
      aiUsage: sanitizeAiUsage(c.aiUsage),
      consoleLogs:
        capConsoleLogs(
          sanitizeConsoleLogs(c.consoleLogs as Array<Record<string, unknown>> | null | undefined),
          DEFAULT_INGEST_LIMITS,
        ) ?? null,
      dialogs: capArray(sanitizeDialogs(c.dialogs), DEFAULT_INGEST_LIMITS.dialogs) ?? null,
      // Demo-mode rows keep writing inline (never case_payloads), which
      // permanently exercises the readers' payload → inline fallback.
      ariaSnapshot: capText(c.ariaSnapshot, DEFAULT_INGEST_LIMITS.ariaSnapshotChars),
      ariaSnapshotJson: capText(c.ariaSnapshotJson, DEFAULT_INGEST_LIMITS.ariaSnapshotChars),
      testSource: capText(c.testSource, DEFAULT_INGEST_LIMITS.testSourceChars),
      testSourceFrames: capSourceFrames(c.testSourceFrames, DEFAULT_INGEST_LIMITS),
      testAnnotations: (c.testAnnotations as never) ?? null,
      tags: tags.length ? tags : null,
      locks: locks.length ? locks : null,
      testMeta,
      browser: c.browser ?? null,
      browserName: resolveBrowserName(c.browser),
      timeout: int32(c.timeout),
      wastedTimeMs: int32(c.wastedTimeMs),
      resources: sanitizeExecutionResources(c.resources),
      workerIndex: int32(c.workerIndex),
      parallelIndex: workerLane(c.parallelIndex),
      shardIndex: int32(c.shardIndex),
      startedAt: int64(c.startedAt),
      didNotRunReason: c.didNotRunReason ?? null,
      expectedStatus,
      blockedBy: c.blockedBy ?? null,
      ...(options.datedFrom ? { createdAt: executionCreatedAt(c.startedAt, options.datedFrom) } : {}),
    });
    rowInputIndices.push(i);
    rowSteps.push(cappedSteps);

    const nrItems = buildNetworkRequestItems(c.networkRequests as Array<Record<string, unknown>> | null | undefined);
    networkRequestBuilders.push({ items: nrItems });
  }

  // A row stored by an earlier request that failed before its steps gets them now.
  const storedWithSteps = storedRows.map((row, i) => ({ ...row, steps: storedSteps[i] }));
  if (runCasesRows.length === 0) {
    await saveBatchSteps(db, testRunId, storedWithSteps);
    await settleFinalAttempts(db, testRunId, storedRows, await fillAttemptHistories(db, testRunId, storedRows));
    return [];
  }

  const rowFragments = await upsertCoverageFragments(db, projectId, rowCoverage);
  const rowCoveragePayload = rowFragments.map((fragments, i) =>
    fragments ? coveragePayloadContent(fragments, rowCoverage[i]!.incomplete === true) : null,
  );
  const perCaseCoverage: TestCoverageCase[] = [];
  rowFragments.forEach((fragments, i) => {
    if (fragments) perCaseCoverage.push({ testCaseId: runCasesRows[i]!.testCaseId, runId: testRunId, fragments });
  });
  const pagePayloadIds = await upsertCasePayloads(db, projectId, [
    ...rowLocatorPages,
    ...rowCodeReach,
    ...rowCoveragePayload,
    ...rowStdout,
    ...rowStderr,
  ]);
  runCasesRows.forEach((row, i) => {
    const content = rowLocatorPages[i];
    row.locatorPagesPayloadId = content ? (pagePayloadIds.get(content) ?? null) : null;
    const reach = rowCodeReach[i];
    row.codeReachPayloadId = reach ? (pagePayloadIds.get(reach) ?? null) : null;
    const coverage = rowCoveragePayload[i];
    row.coveragePayloadId = coverage ? (pagePayloadIds.get(coverage) ?? null) : null;
    const stdout = rowStdout[i];
    row.stdoutPayloadId = stdout ? (pagePayloadIds.get(stdout) ?? null) : null;
    const stderr = rowStderr[i];
    row.stderrPayloadId = stderr ? (pagePayloadIds.get(stderr) ?? null) : null;
  });

  // Whether the run's failures count as occurrences of their clusters (server behavior).
  const [run] = await db.select({ metadata: testRuns.metadata }).from(testRuns).where(eq(testRuns.id, testRunId));
  const countsOccurrences = isEligibleRun({ metadata: run?.metadata }, 'cluster-occurrences');
  await assignFailureClusters(db, projectId, testRunId, pendingClusters, runCasesRows, rowFingerprints, {
    wakeSnoozed: !options.keepSnoozed,
    countsOccurrences,
  });

  const batch = [...runCasesRows, ...storedRows];
  const withoutHistory = await fillAttemptHistories(db, testRunId, batch);

  // ON CONFLICT DO NOTHING + the (run, case, repeat, retries, browser) unique
  // index keep this idempotent across batch retries, while each attempt,
  // browser and repetition of a test stays a row of its own.
  const insertedCases = matchInsertedRunCases(
    runCasesRows,
    await db.insert(testRunsCases).values(runCasesRows).onConflictDoNothing().returning({
      id: testRunsCases.id,
      status: testRunsCases.status,
      testCaseId: testRunsCases.testCaseId,
      retries: testRunsCases.retries,
      repeatEachIndex: testRunsCases.repeatEachIndex,
      browserName: testRunsCases.browserName,
    }),
  );
  await saveBatchSteps(db, testRunId, [
    ...runCasesRows.map((row, i) => ({ ...row, steps: rowSteps[i] })),
    ...storedWithSteps,
  ]);
  await uncountClustersOfSkippedRows(db, runCasesRows, insertedCases, countsOccurrences);
  await settleFinalAttempts(db, testRunId, batch, withoutHistory);

  const result = insertedCases.map((r) => ({
    id: r.id,
    status: r.status,
    testCaseId: r.testCaseId,
    inputIndex: rowInputIndices[r.rowIndex]!,
    passedAfterFailure: runCasesRows[r.rowIndex]!.passedAfterFailure ?? false,
    attempts: runCasesRows[r.rowIndex]!.attempts ?? null,
    failureClusterId: runCasesRows[r.rowIndex]!.failureClusterId ?? null,
  }));

  const nrValues = buildNetworkRequestInsertValues(networkRequestBuilders, insertedCases, testRunId);
  if (nrValues.length > 0) {
    await db.insert(networkRequests).values(nrValues);
  }

  if (!options.keepTestState) await upsertLocatorSnapshots(db, perCaseLocators, testRunId);
  await upsertLocatorUsages(db, projectId, perCaseUsages).catch(() => {});
  await upsertCodeReach(db, projectId, perCaseReach).catch(() => {});
  await upsertTestCoverage(db, projectId, perCaseCoverage).catch(() => {});
  if (!options.keepTestState) await syncTestCaseMetadata(db, caseMetaSnapshots);
  await recordExternalIdDuplicates(db, testRunId, resolved.duplicates);
  await recordTagsTruncated(db, testRunId, cases);
  await recordIngestHealth(
    db,
    testRunId,
    storedDrops(
      rowDrops,
      insertedCases.map((r) => r.rowIndex),
    ),
  );

  return result;
}

/**
 * The `watched` flag of the events and heartbeat answers. The demo cannot see
 * who listens on its BroadcastChannel, so it always answers that someone does,
 * which keeps a reporter's step events flowing.
 */
const DEMO_RUN_WATCHED = true;

/** POST /api/test-runs/:id/events */
export async function apiPostRunEvents(
  id: number,
  body: { streamToken: string; testCases?: StreamEventPayload[]; testCase?: StreamEventPayload },
) {
  const db = await getDemoDb();

  const testRunResults = await db.select().from(testRuns).where(eq(testRuns.id, id));
  const testRun = testRunResults[0];

  if (!testRun) throw demoHttpError(404, 'Test run not found');
  const shardTokenSet = demoShardTokens.get(id) ?? readShardTokensFromMeta(testRun.metadata);
  const isValidShardToken = body.streamToken ? shardTokenSet?.has(body.streamToken) : false;
  await validateAndReviveDemoRun(db, testRun, body.streamToken, !!isValidShardToken);

  const testCaseEvents = Array.isArray(body.testCases) ? body.testCases : [body.testCase];
  // Playwright accepts an empty title (server behavior).
  const validEvents = testCaseEvents.filter((tc): tc is StreamEventPayload =>
    Boolean(tc && typeof tc.title === 'string'),
  );

  const beginEvents = validEvents.filter((tc) => tc.type === 'begin');
  const results = validEvents.filter((tc) => tc.type === 'complete');
  // A result whose fields the database cannot hold is left out, and the rest of the batch stored (server behavior).
  const completeEvents = results.filter((tc) => wireCaseProblem(tc) === null);
  const stepRunEvents = mapStepEventsToRunEvents(validEvents);

  for (const tc of beginEvents) {
    const beginData = testBeginData(tc, Date.now());
    publishDemoRunEvent(id, { type: 'test-begin', data: beginData });
    noteDemoBegin(id, beginData);
  }

  // A test's stop, and its going on, publish as the server's events handler publishes them, on its running attempt.
  for (const tc of validEvents) {
    if (tc.type !== 'test-stopped' && tc.type !== 'test-resumed') continue;
    const stopEvent = testStopRunEvent(tc, demoRunningCase(id, tc));
    if (stopEvent) publishDemoRunEvent(id, stopEvent);
  }

  // Step events publish in batch order through the helper the server's events
  // handler (server/api/test-runs/[id]/events.post.ts) uses.
  for (const stepEvent of stepRunEvents) publishDemoRunEvent(id, stepEvent);
  noteDemoSteps(id, validEvents);
  for (const tc of results) noteDemoComplete(id, tc);

  // Mirrors the server's stuck check, on the time the run's events reached (`./stuck-tests`).
  await checkDemoStuckTests(db, testRun, validEvents);

  if (completeEvents.length === 0) {
    return { success: true, processed: beginEvents.length + stepRunEvents.length, watched: DEMO_RUN_WATCHED };
  }

  // The wire-field → RunCaseInput mapping the server's ingest routes use.
  const cases: RunCaseInput[] = completeEvents.map(mapWireCaseToRunCase);

  const insertedRunCases = await persistRunCases(db, testRun.projectId, id, cases, true);

  // Derive status counts from the actually inserted rows (the unique index can
  // skip duplicates), matching the server's events handler.
  const insertedStatusCounts = insertedRunCases.reduce(
    (acc: Record<string, number>, row: { status: string }) => {
      acc[row.status] = (acc[row.status] || 0) + 1;
      return acc;
    },
    {} as Record<string, number>,
  );

  // `totalTests` is the planned suite size set at /start, so it is left as-is
  // here — incrementing per row would count retry attempts as extra tests
  // (mirrors the server's events handler).
  const updatedRuns = await db
    .update(testRuns)
    .set({
      updatedAt: new Date(),
      passedTests: sql`${testRuns.passedTests} + ${insertedStatusCounts['passed'] || 0}`,
      failedTests: sql`${testRuns.failedTests} + ${countFailedFromTally(insertedStatusCounts)}`,
      skippedTests: sql`${testRuns.skippedTests} + ${insertedStatusCounts['skipped'] || 0}`,
      didNotRunTests: sql`${testRuns.didNotRunTests} + ${insertedStatusCounts['didnotrun'] || 0}`,
    })
    .where(eq(testRuns.id, id))
    .returning();

  const updatedRun = updatedRuns[0] ?? testRun;

  // The persisted execution id and the failure cluster the attempt joined ride along, so the live run page deep-links
  // each row to its real case page and files a failure under its cluster (mirrors the server's events handler).
  const persistedByInputIndex = new Map(
    insertedRunCases.filter((r) => r.inputIndex >= 0).map((r) => [r.inputIndex, r]),
  );
  const labels = await clusterLabels(
    db,
    insertedRunCases.map((r) => r.failureClusterId),
  );

  for (const [index, tc] of completeEvents.entries()) {
    const stored = persistedByInputIndex.get(index);
    const persisted = stored && { ...stored, failureCluster: labels.get(stored.failureClusterId!) ?? null };
    publishDemoRunEvent(id, { type: 'test-completed', data: testCompletedData(tc, cases[index]!, persisted) });
  }

  publishDemoRunEvent(id, {
    type: 'run-progress',
    data: {
      totalTests: updatedRun.totalTests,
      passedTests: updatedRun.passedTests,
      failedTests: updatedRun.failedTests,
      skippedTests: updatedRun.skippedTests,
      didNotRunTests: updatedRun.didNotRunTests,
    },
  });
  // Also to every list showing the run (the server's `publishRunProgress`).
  publishDemoRunProgress({
    runId: id,
    projectId: testRun.projectId,
    totalTests: updatedRun.totalTests,
    passedTests: updatedRun.passedTests,
    failedTests: updatedRun.failedTests,
    skippedTests: updatedRun.skippedTests,
    didNotRunTests: updatedRun.didNotRunTests,
  });

  return { success: true, processed: insertedRunCases.length + beginEvents.length, watched: DEMO_RUN_WATCHED };
}

/** POST /api/test-runs/:id/heartbeat */
export async function apiHeartbeatTestRun(id: number, body: { streamToken?: string; at?: number }) {
  const db = await getDemoDb();

  const testRunResults = await db.select().from(testRuns).where(eq(testRuns.id, id));
  const testRun = testRunResults[0];

  if (!testRun) throw demoHttpError(404, 'Test run not found');
  const shardTokenSet = demoShardTokens.get(id) ?? readShardTokensFromMeta(testRun.metadata);
  const isValidShardToken = body.streamToken ? shardTokenSet?.has(body.streamToken) : false;
  await validateAndReviveDemoRun(db, testRun, body.streamToken, !!isValidShardToken);

  await db.update(testRuns).set({ updatedAt: new Date() }).where(eq(testRuns.id, id));
  // The simulator's heartbeat carries the virtual time a hanging test reached: the stuck check runs at it.
  if (typeof body.at === 'number') await checkDemoStuckTests(db, testRun, [{ startedAt: body.at }]);

  return { success: true, watched: DEMO_RUN_WATCHED };
}

/**
 * POST /api/test-runs/:id/live-resources: the demo keeps nothing between
 * posts, so its simulator sends every point each time (`reset`) and each post
 * reaches the run page as it is.
 */
export async function apiLiveResourcesTestRun(
  id: number,
  body: { streamToken?: string } & Record<string, unknown>,
): Promise<WireLiveResourcesAnswer> {
  const db = await getDemoDb();
  const [testRun] = await db.select().from(testRuns).where(eq(testRuns.id, id));
  if (!testRun) throw demoHttpError(404, 'Test run not found');
  const shardTokenSet = demoShardTokens.get(id) ?? readShardTokensFromMeta(testRun.metadata);
  const isValidShardToken = body.streamToken ? shardTokenSet?.has(body.streamToken) : false;
  await validateAndReviveDemoRun(db, testRun, body.streamToken, !!isValidShardToken);
  const post = sanitizeLiveResources(body);
  if (!post) throw demoHttpError(400, 'The post carries no resource series');
  publishDemoRunEvent(id, { type: 'resources', data: { ...post } });
  return { watched: DEMO_RUN_WATCHED };
}

/** POST /api/test-runs/:id/finish (demo mode has no pending uploads) */
/**
 * The resource findings of the run recorded last: the demo's database has one connection, which holds one
 * transaction at a time, so runs that finish together record their findings in turn.
 */
let recordingFindings: Promise<unknown> = Promise.resolve();

/**
 * What a finished run records beside its own row: its incident flag, its markers, its resource findings, its
 * rollup and the links its failing tests name. Written before the run is announced finished: the run page reads the run once on `run-finished`, and the
 * demo has no reports poll to read it again.
 */
async function recordFinishedRun(db: DemoDb, id: number): Promise<void> {
  await recordRunHealth(db, id).catch(() => {});
  await syncAutoMarkersForRun(db, id).catch(() => {});
  await syncEnvironmentMarkersForRun(db, id).catch(() => {});
  recordingFindings = recordingFindings.then(() => recordRunResourceFindings(db, id)).catch(() => {});
  await recordingFindings;
  await upsertDailyRollup(db, id).catch(() => {});
  await linkDemoDeclaredIssues(db, id).catch(() => {});
}

export async function apiFinishTestRun(id: number, body: TestRunFinishPayload) {
  const db = await getDemoDb();

  const testRunResults = await db.select().from(testRuns).where(eq(testRuns.id, id));
  const testRun = testRunResults[0];

  if (!testRun) throw demoHttpError(404, 'Test run not found');
  const durationProblem = runDurationProblem(body.duration);
  if (durationProblem) throw demoHttpError(400, `Invalid ${durationProblem}`);
  const streamToken = body.streamToken;
  const shardTokenSet = demoShardTokens.get(id) ?? readShardTokensFromMeta(testRun.metadata);
  const isValidShardToken = streamToken ? shardTokenSet?.has(streamToken) : false;
  await validateAndReviveDemoRun(db, testRun, streamToken, !!isValidShardToken);
  await applyReporterKeep(db, id, body.keep);

  const isSharded = !!(testRun.shardTotal && testRun.shardTotal > 1);
  // This reporter's resource report, in its own row next to the other shards'.
  const incomingResources = sanitizeResourceReport(body.resourceReport);
  if (incomingResources) await saveResourceReportPart(db, id, incomingResources);
  await saveEnvironmentSnapshots(db, id, body.environments);

  if (isSharded) {
    const flakyTests = body.flakyTests ?? 0;

    // This shard's test durations, span and the files its reporter did not send join the others', and the run's start
    // and duration become its shards'.
    await recordShardEnd(
      db,
      id,
      shardSpan(body, Date.now()),
      (metadata) =>
        withShardDurations(
          withIngestHealth(metadata, reportedNotKept(body.metadata)),
          Array.isArray(body.durations) ? body.durations : [],
        ),
      {
        updatedAt: new Date(),
        status: 'running',
        // The run's test counters are left as they are: every case arrives as a
        // streamed event, which the events endpoint counted, and they are
        // recomputed distinctly once all shards finish. Only flakyTests adds up
        // here (server behavior).
        flakyTests: sql`${testRuns.flakyTests} + ${flakyTests}`,
        shardsFinished: sql`${testRuns.shardsFinished} + 1`,
        // The first shard to report a branch names the run's branch.
        branch: sql`COALESCE(${testRuns.branch}, ${resolveRunBranch(body.metadata)})`,
        ...(body.isFullRun !== undefined && { isFullRun: body.isFullRun !== false ? 1 : 0 }),
        ...(body.filterDetails !== undefined && { filterDetails: body.filterDetails ?? null }),
      },
      // This shard's steps and errors outside any test join the other shards' (server behavior).
      Array.isArray(body.setupSteps) ? body.setupSteps : [],
      storableRunErrors(body.runErrors) ?? [],
    );

    // This shard is done — drop its token so it cannot send more events.
    if (streamToken) {
      demoShardTokens.get(id)?.delete(streamToken);
      await removeStoredDemoShardToken(db, id, streamToken);
    }

    const updated = await db.select().from(testRuns).where(eq(testRuns.id, id));
    const updatedRun = updated[0];

    let finalStatus: string | undefined;

    if (
      updatedRun &&
      updatedRun.shardsFinished != null &&
      updatedRun.shardTotal != null &&
      updatedRun.shardsFinished >= updatedRun.shardTotal
    ) {
      // Recompute distinct-test counters from the persisted rows (the per-shard
      // events counted attempts), so a flaky-only sharded run reads as passed —
      // mirrors the server's finish handler.
      const counts = await computeRunCountsFromRows(db, id);
      finalStatus = shardedRunStatus(readShardSpans(updatedRun.metadata), counts.failedTests);
      // The planned total (summed across shards), or the distinct rows when a shard planned none.
      const totalTests = Math.max(updatedRun.totalTests ?? 0, counts.totalTests);

      const stats = durationStats(readShardDurations(updatedRun.metadata));
      await addSplitCheckError(db, id);

      await db
        .update(testRuns)
        .set({
          status: finalStatus,
          streamToken: null,
          totalTests,
          passedTests: counts.passedTests,
          failedTests: counts.failedTests,
          skippedTests: counts.skippedTests,
          didNotRunTests: counts.didNotRunTests,
          flakyTests: counts.flakyTests,
          avgTestDuration: stats?.avg ?? null,
          p90TestDuration: stats?.p90 ?? null,
          p95TestDuration: stats?.p95 ?? null,
          updatedAt: new Date(),
        })
        .where(eq(testRuns.id, id));

      await recordFinishedRun(db, id);

      publishDemoRunEvent(id, {
        type: 'run-finished',
        data: {
          status: finalStatus,
          duration: updatedRun.duration,
          totalTests,
          passedTests: counts.passedTests,
          failedTests: counts.failedTests,
          skippedTests: counts.skippedTests,
          didNotRunTests: counts.didNotRunTests,
          flakyTests: counts.flakyTests,
        },
      });

      publishDemoGlobalEvent({ type: 'run-finished', runId: id, projectId: testRun.projectId, status: finalStatus });
      forgetDemoRun(id);
      publishDemoGlobalEvent({ type: 'rollup-updated', runId: id, projectId: testRun.projectId });
    } else {
      publishDemoRunEvent(id, {
        type: 'run-progress',
        data: {
          totalTests: updatedRun?.totalTests ?? testRun.totalTests,
          passedTests: updatedRun?.passedTests ?? testRun.passedTests,
          failedTests: updatedRun?.failedTests ?? testRun.failedTests,
          skippedTests: updatedRun?.skippedTests ?? testRun.skippedTests,
          didNotRunTests: updatedRun?.didNotRunTests ?? testRun.didNotRunTests,
          shardsFinished: updatedRun?.shardsFinished ?? 0,
          shardTotal: updatedRun?.shardTotal,
        },
      });
    }

    return { success: true, runId: id, runUrl: publicRunUrl(id), status: finalStatus ?? 'running' };
  }

  // Non-sharded
  const status = body.status ?? 'failed';
  const duration = finishedRunDuration(body.duration, testRun.startTime);

  let avgTestDuration: number | null = null;
  let p90TestDuration: number | null = null;
  let p95TestDuration: number | null = null;

  if (body.durations && Array.isArray(body.durations)) {
    const stats = durationStats(body.durations);
    if (stats) {
      avgTestDuration = stats.avg;
      p90TestDuration = stats.p90;
      p95TestDuration = stats.p95;
    }
  }

  // Mirrors the server: flaky results come from the attempts the run streamed.
  const { flakyTests } = await computeRunCountsFromRows(db, id);

  // Fold timed-out into failed (see shared/utils/test-counts.ts).
  const hasBodyFailed = body.failedTests !== undefined || body.timedOutTests !== undefined;
  const failedTestsValue = hasBodyFailed
    ? sumFailedAndTimedOut(body.failedTests, body.timedOutTests)
    : testRun.failedTests;

  const runErrors = storableRunErrors(body.runErrors);

  // Mirrors the server: the reporter's final metadata, built from the run's as stored at the write, when it sent one.
  const reportedMetadata = (stored: Record<string, unknown>) => finishedRunMetadata(body.metadata, stored);
  const settledRun = await settleStreamedRun(
    db,
    id,
    {
      status,
      duration,
      streamToken: null,
      ...(body.totalTests !== undefined && { totalTests: body.totalTests }),
      ...(body.passedTests !== undefined && { passedTests: body.passedTests }),
      ...(hasBodyFailed && { failedTests: failedTestsValue }),
      ...(body.skippedTests !== undefined && { skippedTests: body.skippedTests }),
      ...(body.didNotRunTests !== undefined && { didNotRunTests: body.didNotRunTests }),
      flakyTests,
      ...(avgTestDuration !== null && { avgTestDuration }),
      ...(p90TestDuration !== null && { p90TestDuration }),
      ...(p95TestDuration !== null && { p95TestDuration }),
      ...(body.metadata && { branch: resolveRunBranch(body.metadata) }),
      ...(body.label !== undefined && { label: body.label }),
      ...(body.playwrightVersion && { playwrightVersion: body.playwrightVersion }),
      ...(body.reporterVersion && { reporterVersion: body.reporterVersion }),
      ...runStepColumns(body.setupSteps),
      ...(runErrors && { runErrors }),
      ...(body.isFullRun !== undefined && { isFullRun: body.isFullRun !== false ? 1 : 0 }),
      ...(body.filterDetails !== undefined && { filterDetails: body.filterDetails ?? null }),
    },
    body.metadata ? reportedMetadata : null,
  );
  if (!settledRun) {
    const [current] = await db.select({ status: testRuns.status }).from(testRuns).where(eq(testRuns.id, id));
    return { success: true, runId: id, runUrl: publicRunUrl(id), status: current?.status ?? status };
  }

  await recordFinishedRun(db, id);

  publishDemoRunEvent(id, {
    type: 'run-finished',
    data: {
      status,
      duration,
      totalTests: body.totalTests ?? testRun.totalTests,
      passedTests: body.passedTests ?? testRun.passedTests,
      failedTests: failedTestsValue,
      skippedTests: body.skippedTests ?? testRun.skippedTests,
      didNotRunTests: body.didNotRunTests ?? testRun.didNotRunTests,
      flakyTests,
    },
  });

  publishDemoGlobalEvent({ type: 'run-finished', runId: id, projectId: testRun.projectId, status });
  forgetDemoRun(id);
  publishDemoGlobalEvent({ type: 'rollup-updated', runId: id, projectId: testRun.projectId });

  return { success: true, runId: id, runUrl: publicRunUrl(id), status };
}

/**
 * POST /api/demo/cancel-stale-runs — demo-only endpoint.
 *
 * Cancels the simulator's runs left in a non-terminal state by a page that is gone (closed or reloaded mid-run, so no
 * finish call ever arrived). The runs of a page still holding its lock (`liveSimulatorPages`) are left alone, and a
 * browser that cannot list the locks cancels nothing. Called by the simulator UI on mount.
 */
export async function apiCancelStaleSimulatorRuns() {
  const pages = await liveSimulatorPages();
  if (!pages) return { success: true, cancelled: 0 };
  const livePages = new Set(pages);

  const db = await getDemoDb();
  const prefix = DEMO_SIMULATOR_INSTANCE_ID;
  const unfinished = await db
    .select({ id: testRuns.id, instanceId: testRuns.instanceId })
    .from(testRuns)
    .where(
      and(
        sql`substr(${testRuns.instanceId}, 1, ${prefix.length}) = ${prefix}`,
        or(eq(testRuns.status, 'running'), eq(testRuns.status, 'initializing'), eq(testRuns.status, 'finalizing')),
      ),
    );
  const staleIds = unfinished
    .filter((run) => {
      const page = simulatorPageOf(run.instanceId);
      return page !== null && !livePages.has(page);
    })
    .map((run) => run.id);
  if (!staleIds.length) return { success: true, cancelled: 0 };

  const cancelledRuns = await db
    .update(testRuns)
    .set({ status: 'cancelled', streamToken: null, updatedAt: new Date() })
    .where(
      and(
        inArray(testRuns.id, staleIds),
        or(eq(testRuns.status, 'running'), eq(testRuns.status, 'initializing'), eq(testRuns.status, 'finalizing')),
      ),
    )
    .returning({ id: testRuns.id, projectId: testRuns.projectId });

  for (const run of cancelledRuns) {
    publishDemoGlobalEvent({ type: 'run-cancelled', runId: run.id, projectId: run.projectId, status: 'cancelled' });
    forgetDemoRun(run.id);
  }

  return { success: true, cancelled: cancelledRuns.length };
}

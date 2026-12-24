import {
  failureClusters,
  failureDiagnoses,
  testRuns,
  testRunsCases,
  testCases,
  projects,
  entityLinks,
  clusterMergeSuggestions,
  projectIntegrations,
} from '../../server/database/schema';
import { eq, and, asc, desc, gte, sql, inArray, notInArray, or, isNull, lte, type SQL } from 'drizzle-orm';
import { makeTimeBuckets } from './analytics/common';
import { isLabRun } from './probes';
import { splitSuitePath } from '../utils/suites';
import { FAILED_STATUS_KEYS } from '../utils/test-counts';

import type { DrizzleDB } from './db';
import type { HandbackActor } from '../handback-outcomes';
import type { ClusterLatestHeadline, OpenFailureCluster, OccurrenceSeriesPoint } from '../../types/api';
import { appendedTriageNote, splitFailureCluster } from './failure-cluster-ops';
import { newestRunFirst, startedAfter } from './run-order';
import { clusterIssueChips, clusterIssueFilings, clusterKnownIssues } from './known-issues';
import { readRunIncident } from '../run-incident';
import {
  getQuarantinedCaseIds,
  countQuarantinedClusterTests,
  listQuarantine,
  addQuarantine,
  releaseQuarantine,
} from './quarantine';
import {
  clusterClue,
  computeSnooze,
  DEFAULT_NEEDS_TICKET_AFTER_DAYS,
  isClusterStatus,
  isTriageLineInput,
  isTriageNoteInput,
  type SnoozeOption,
} from '../inbox-queues';
import { resolveProjectIntegration } from '#shared/integrations/binding';
import { parsePlaywrightError } from '#shared/error-parse';
import { failingStepParams } from '#shared/describe-failure';
import { caseHeadline } from '#shared/failure-verdict';
import { computeClusterState, ticketReconcileKey, type ClusterState } from '#shared/cluster-state';
import {
  CI_RUN_ORIGINS,
  eligibleRunSql,
  incidentRunSql,
  LOCAL_RUN_ORIGINS,
  notPrivateRun,
  runOriginIn,
  UNFINISHED_RUN_STATUSES,
  type RunOriginKind,
} from '#shared/run-eligibility';
import { projectDefaultBranch, resolveStoredDefaultBranches } from '../../server/utils/scm/stored-default-branch';
import { computeNextStep, type FlakeLabStepFacts, type NextStep } from '#shared/next-step';
import { getFlakeLabStepFacts } from './flake-lab';
import { clusterFirstFailingDeploy } from './deployed-changes';
import { mayHaveFlakeSuspects } from './flake-profile';
import { isCapabilityHidden, isPassiveCapabilityDeclined } from './capabilities';
import { getLocatorHealing } from '../../server/utils/locator-healing';
import { readStepsOf } from '../../server/utils/execution-steps';
import { resolveRunBranch } from '../../server/utils/run-branch';
import { projectLinkRepositoryUrl } from '../../server/utils/scm/link-repository';
import { commitUrl, isPlainRevision } from '#shared/scm-urls';
import type { LocatorHealingResult } from '#shared/locator-healing.types';
import {
  patchApplies,
  patchStillAppliesAtFix,
  storedPatchValidation,
  storedPatchValidationAtFix,
  type PatchValidationStatus,
} from '#shared/patch';
import type { BisectResult } from '@piwitests/core/bisect';
import type { BisectedCommit } from '#shared/reproduce';

/**
 * The cluster's completed diagnosis reduced to the facts the cluster state and
 * the next-step policy read: whether a completed diagnosis exists, its one-line
 * summary, the file its patch touches, whether it has a patch and how that
 * patch validated against the code the model was shown, and whether it still
 * applied at the commit of the cluster's verified fix.
 */
export interface ClusterPatchFacts {
  diagnosisCompleted: boolean;
  summary: string | null;
  patchFile: string | null;
  hasPatch: boolean;
  patchValidationStatus: PatchValidationStatus | null;
  patchAppliesCleanly: boolean;
  /** The patch still applied at the commit of the fix that landed in `fixLandedRunId`, its change not there. */
  patchAppliesAtFix: boolean;
  /** The cluster's recorded fix, diagnosis-verified, stored a check of the patch at its commit that judged it. */
  patchCheckedAtFix: boolean;
  /** That check found the patch applying, its change not in the code. */
  patchAppliesAtCheck: boolean;
  /** The check stored at the cluster's latest diagnosis-verified fix found the patch in the code. */
  patchInCodeAtCheck: boolean;
  /** The diagnosis ran after the fix landed at `fixLandedAt`, so its own patch check read the code the fix left. */
  diagnosedAfterFix: boolean;
}

/**
 * The page of a resolved cluster's fix commit on the project's pinned repository, or null when the cluster is open,
 * has no fix commit, its commit is not a plain revision, or the project has no repository on a known host.
 */
export async function clusterFixCommitUrl(
  db: DrizzleDB,
  cluster: { projectId: number; status: string | null; fixCommit: string | null; fixLandedRunId: number | null },
): Promise<string | null> {
  if (cluster.status !== 'resolved' || !cluster.fixCommit || cluster.fixLandedRunId == null) return null;
  if (!isPlainRevision(cluster.fixCommit)) return null;
  return commitUrl(await projectLinkRepositoryUrl(db, cluster.projectId), cluster.fixCommit);
}

export async function getClusterPatchFacts(
  db: DrizzleDB,
  clusterId: number,
  cluster: { fixLandedRunId?: number | null; fixLandedAt?: Date | null } = {},
): Promise<ClusterPatchFacts> {
  const [diag] = await db
    .select({
      status: failureDiagnoses.status,
      summary: failureDiagnoses.summary,
      details: failureDiagnoses.details,
      createdAt: failureDiagnoses.createdAt,
    })
    .from(failureDiagnoses)
    .where(and(eq(failureDiagnoses.clusterId, clusterId), eq(failureDiagnoses.scope, 'cluster')));
  if (!diag || diag.status !== 'completed') {
    return {
      diagnosisCompleted: false,
      summary: null,
      patchFile: null,
      hasPatch: false,
      patchValidationStatus: null,
      patchAppliesCleanly: false,
      patchAppliesAtFix: false,
      patchCheckedAtFix: false,
      patchAppliesAtCheck: false,
      patchInCodeAtCheck: false,
      diagnosedAfterFix: false,
    };
  }
  const details = (diag.details ?? null) as {
    suggestedFix?: { patch?: unknown; file?: unknown; description?: unknown };
  } | null;
  const sf = details?.suggestedFix ?? null;
  const hasPatch = typeof sf?.patch === 'string' && sf.patch.trim() !== '';
  const validationStatus = storedPatchValidation(details)?.status ?? null;
  // A check that could not read the code at the fix judges nothing.
  const storedAtFix = storedPatchValidationAtFix(details);
  const judged = storedAtFix && storedAtFix.status !== 'unchecked' ? storedAtFix : null;
  const checkAtFix = judged && judged.runId === cluster.fixLandedRunId ? judged : null;
  return {
    diagnosisCompleted: true,
    summary: diag.summary ?? (typeof sf?.description === 'string' ? sf.description : null),
    patchFile: typeof sf?.file === 'string' ? sf.file : null,
    hasPatch,
    patchValidationStatus: hasPatch ? validationStatus : null,
    patchAppliesCleanly: hasPatch && patchApplies(validationStatus),
    patchAppliesAtFix: hasPatch && patchStillAppliesAtFix(storedPatchValidationAtFix(details), cluster.fixLandedRunId),
    patchCheckedAtFix: hasPatch && checkAtFix != null,
    patchAppliesAtCheck: hasPatch && checkAtFix != null && !checkAtFix.inCode && patchApplies(checkAtFix.status),
    patchInCodeAtCheck: hasPatch && judged?.inCode === true,
    diagnosedAfterFix:
      cluster.fixLandedAt != null && diag.createdAt != null && diag.createdAt.getTime() > cluster.fixLandedAt.getTime(),
  };
}

/**
 * The headline of a cluster's latest occurrence, read from its stored error and
 * steps; the cluster's sample error, kept from its first occurrence, when that
 * execution has none. Null when neither carries an error.
 */
export function clusterLatestHeadline(
  cluster: { sampleError: string | null; lastSeenRunId: number; firstSeenRunId: number },
  latestExec: { error: string | null; steps: unknown } | null,
): ClusterLatestHeadline | null {
  const latest = latestExec?.error ? caseHeadline({ error: latestExec.error, steps: latestExec.steps }) : null;
  if (latest) return { parts: latest.parts, detail: latest.detail, source: 'latest', runId: cluster.lastSeenRunId };
  const first = cluster.sampleError ? caseHeadline({ error: cluster.sampleError }) : null;
  return first ? { parts: first.parts, detail: first.detail, source: 'first', runId: cluster.firstSeenRunId } : null;
}

/** The locator-healing facts the next-step policy reads. */
export interface HealingStepFacts {
  hasHealingRecommendation: boolean;
  healingEditAvailable: boolean;
}

/**
 * The next-step facts of one execution's locator healing: a usable
 * recommendation, counted only in a project that shows locator healing (the
 * capability neither declined nor inapplicable, the rule its Locator fix section
 * follows), and whether it comes with a git-applyable edit of the failing line.
 */
export async function getHealingStepFacts(
  db: DrizzleDB,
  projectId: number | null | undefined,
  healing: LocatorHealingResult | null,
): Promise<HealingStepFacts> {
  const recommends = Boolean(healing && healing.applicable !== false && healing.recommendation?.recommended);
  const shown =
    recommends && projectId != null && !(await isCapabilityHidden(db, projectId, 'locator-healing').catch(() => false));
  return {
    hasHealingRecommendation: shown,
    healingEditAvailable: shown && Boolean(healing?.edit?.unifiedDiff),
  };
}

type ProjectScope = 'all' | Set<number>;

/** The most recent runs the state line reads to find those that could have shown a cluster's failure. */
const STATE_LINE_RUNS_SCANNED = 200;

/** The most runs the state line counts a failure as not seen for. */
const STATE_LINE_RUNS = 50;

/** Statuses of an execution that never ran its test, or stopped it before its end. */
const NOT_RUN_STATUSES = ['skipped', 'didnotrun', 'interrupted'];

/** Statuses of a run that ran to its end: not stopped, cancelled or cut by the global timeout. */
const RAN_TO_END_RUN_STATUSES = ['passed', 'failed'];

/** The run error Playwright reports when `maxFailures` stops a run, as a `LIKE` pattern. */
const MAX_FAILURES_STOP_PATTERN = '%Testing stopped early after % maximum allowed failures%';

/**
 * The runs of `runs` that reported every test of the whole suite: a run of the
 * whole suite that ran to its end, and that `maxFailures` did not stop (no run
 * error saying so, no execution it did not run for that reason).
 */
async function wholeSuiteReportedRunIds(
  db: DrizzleDB,
  runs: ReadonlyArray<{ id: number; isFullRun: number; status: string; didNotRunTests: number }>,
): Promise<Set<number>> {
  const ended = runs.filter((run) => run.isFullRun && RAN_TO_END_RUN_STATUSES.includes(run.status));
  if (ended.length === 0) return new Set();
  const stoppedByError = await db
    .select({ id: testRuns.id })
    .from(testRuns)
    .where(
      and(
        inArray(
          testRuns.id,
          ended.map((run) => run.id),
        ),
        sql`cast(${testRuns.runErrors} as text) like ${MAX_FAILURES_STOP_PATTERN}`,
      ),
    );
  const withUnrun = ended.filter((run) => run.didNotRunTests > 0).map((run) => run.id);
  const stoppedByCount = withUnrun.length
    ? await db
        .selectDistinct({ id: testRunsCases.testRunId })
        .from(testRunsCases)
        .where(and(inArray(testRunsCases.testRunId, withUnrun), eq(testRunsCases.didNotRunReason, 'max-failures')))
    : [];
  const stopped = new Set([...stoppedByError, ...stoppedByCount].map((row) => row.id));
  return new Set(ended.map((run) => run.id).filter((id) => !stopped.has(id)));
}

/**
 * The runs the cluster state counts, newest first: the run the cluster was last
 * seen in, and the runs since that could have shown its failure and did not.
 * Such a run is eligible for fix verification (no lab run, bisect step,
 * reproduction or environment incident), finished, on the branch the cluster
 * last failed on or the default branch, holds no execution of the cluster, and
 * ran every test of the cluster it holds: one it holds only as skipped, not
 * run or interrupted did not run. A partial run must also hold every test the
 * cluster covers; a run of the whole suite that reported every test need not,
 * since a test it does not hold no longer exists, but it must hold an
 * execution of some test. A run stopped before its end (interrupted,
 * cancelled, timed out, or by `maxFailures`) is held to the partial run's
 * rule. Any other run did not skip the failure. Only the runs since the last
 * one it was seen in are read: the state counts those.
 */
async function clusterStateRunIds(
  db: DrizzleDB,
  cluster: { id: number; projectId: number; lastSeenRunId: number },
  lastSeenBranch: string | null,
  affectedTests: number,
): Promise<number[]> {
  const runs = await db
    .select({
      id: testRuns.id,
      branch: testRuns.branch,
      isFullRun: testRuns.isFullRun,
      status: testRuns.status,
      didNotRunTests: testRuns.didNotRunTests,
    })
    .from(testRuns)
    .where(
      and(
        eq(testRuns.projectId, cluster.projectId),
        or(
          eq(testRuns.id, cluster.lastSeenRunId),
          and(eligibleRunSql('fix-verification'), notInArray(testRuns.status, [...UNFINISHED_RUN_STATUSES])),
        ),
      ),
    )
    .orderBy(desc(testRuns.startTime), desc(testRuns.id))
    .limit(STATE_LINE_RUNS_SCANNED);
  const seenAt = runs.findIndex((run) => run.id === cluster.lastSeenRunId);
  const since = seenAt < 0 ? runs : runs.slice(0, seenAt);
  const defaultBranch = since.length ? await projectDefaultBranch(db, cluster.projectId) : null;
  const failedBranch = lastSeenBranch?.trim() || null;
  const onBranch = since.filter((run) => {
    const branch = run.branch?.trim() || null;
    return branch === failedBranch || (branch != null && branch === defaultBranch);
  });
  const ids = onBranch.map((run) => run.id);
  const notRun = sql.join(
    NOT_RUN_STATUSES.map((status) => sql`${status}`),
    sql`, `,
  );
  // Per run, the cluster's tests it holds, those it ran, and its executions of the cluster.
  const held = ids.length
    ? await db
        .select({
          runId: testRunsCases.testRunId,
          tests: sql<number>`count(distinct ${testRunsCases.testCaseId})`,
          ran: sql<number>`count(distinct case when ${testRunsCases.status} not in (${notRun}) then ${testRunsCases.testCaseId} end)`,
          occurred: sql<number>`sum(case when ${testRunsCases.failureClusterId} = ${cluster.id} then 1 else 0 end)`,
        })
        .from(testRunsCases)
        .where(
          and(
            inArray(testRunsCases.testRunId, ids),
            inArray(
              testRunsCases.testCaseId,
              db
                .select({ testCaseId: testRunsCases.testCaseId })
                .from(testRunsCases)
                .where(eq(testRunsCases.failureClusterId, cluster.id)),
            ),
          ),
        )
        .groupBy(testRunsCases.testRunId)
    : [];
  const heldByRun = new Map(held.map((row) => [row.runId, row]));
  const wholeSuite = await wholeSuiteReportedRunIds(db, onBranch);
  // A run of the whole suite holding none of the cluster's tests counts only when it recorded an execution at all.
  const bare = onBranch.filter((run) => wholeSuite.has(run.id) && !heldByRun.has(run.id)).map((run) => run.id);
  const recorded = new Set(
    bare.length
      ? (
          await db
            .select({ id: testRuns.id })
            .from(testRuns)
            .where(
              and(
                inArray(testRuns.id, bare),
                sql`exists (select 1 from ${testRunsCases} where ${testRunsCases.testRunId} = ${testRuns.id})`,
              ),
            )
        ).map((run) => run.id)
      : [],
  );
  const skipped = onBranch
    .filter((run) => {
      const row = heldByRun.get(run.id);
      if (!row) return recorded.has(run.id);
      if (Number(row.occurred) > 0) return false;
      const ran = Number(row.ran);
      return ran >= Math.max(1, affectedTests) || (wholeSuite.has(run.id) && ran === Number(row.tests));
    })
    .map((run) => run.id);
  return [...skipped, ...(seenAt < 0 ? [] : [cluster.lastSeenRunId])].slice(0, STATE_LINE_RUNS);
}

/** Whether a cluster's failure goes on, from its state runs: no run since its last occurrence could have shown it. */
function goesOnFromStateRuns(stateRunIds: readonly number[], lastSeenRunId: number): boolean {
  return !stateRunIds.some((id) => id !== lastSeenRunId);
}

/**
 * Whether a cluster's failure goes on: no run since the last one it was seen in could have shown it and did not, by
 * the frame of its state line (`clusterStateRunIds`). The execution page reads it as the cluster page does.
 */
export async function clusterFailureGoesOn(
  db: DrizzleDB,
  cluster: { id: number; projectId: number; lastSeenRunId: number },
): Promise<boolean> {
  const [[lastRun], [countRow]] = await Promise.all([
    db.select({ branch: testRuns.branch }).from(testRuns).where(eq(testRuns.id, cluster.lastSeenRunId)),
    db
      .select({ affectedTests: sql<number>`count(distinct ${testRunsCases.testCaseId})` })
      .from(testRunsCases)
      .where(eq(testRunsCases.failureClusterId, cluster.id)),
  ]);
  const affectedTests = Number(countRow?.affectedTests ?? 0);
  const stateRunIds = await clusterStateRunIds(db, cluster, lastRun?.branch ?? null, affectedTests);
  return goesOnFromStateRuns(stateRunIds, cluster.lastSeenRunId);
}

/**
 * The run a cluster's fix regressed in: the first run, by start time, that started after the fix landed (its stored
 * `fixLandedAt`, the fix's run id breaking a tie) and failed the cluster again where fix verification counts a
 * regression (a run it reads, on the fix's branch or the default branch, `classifyFailingRun`). A fix whose run is gone
 * has no branch, as fix verification reads it. Null when the fix's moment is unknown or every such run is gone.
 */
async function clusterRegressedSinceRunId(
  db: DrizzleDB,
  cluster: { id: number; projectId: number; fixLandedRunId: number; fixLandedAt: Date | null },
): Promise<number | null> {
  const [fixRun] = await db
    .select({ startTime: testRuns.startTime, branch: testRuns.branch, metadata: testRuns.metadata })
    .from(testRuns)
    .where(eq(testRuns.id, cluster.fixLandedRunId));
  const fixedAt = cluster.fixLandedAt ?? fixRun?.startTime ?? null;
  if (!fixedAt) return null;
  const fixBranch = fixRun ? (fixRun.branch ?? resolveRunBranch(fixRun.metadata))?.trim() || null : null;
  const defaultBranch = await projectDefaultBranch(db, cluster.projectId);
  const [first] = await db
    .select({ id: testRuns.id })
    .from(testRuns)
    .where(
      and(
        eq(testRuns.projectId, cluster.projectId),
        inArray(
          testRuns.id,
          db
            .select({ runId: testRunsCases.testRunId })
            .from(testRunsCases)
            .where(
              and(
                eq(testRunsCases.failureClusterId, cluster.id),
                inArray(testRunsCases.status, [...FAILED_STATUS_KEYS]),
              ),
            ),
        ),
        startedAfter({ id: cluster.fixLandedRunId, startTime: fixedAt }),
        eligibleRunSql('fix-verification'),
        or(
          fixBranch ? eq(testRuns.branch, fixBranch) : sql`coalesce(${testRuns.branch}, '') = ''`,
          eq(testRuns.branch, defaultBranch),
        ),
      ),
    )
    .orderBy(asc(testRuns.startTime), asc(testRuns.id))
    .limit(1);
  return first?.id ?? null;
}

/** Affected tests the cluster detail payload lists; `affectedTests` carries the full count. */
export const CLUSTER_DETAIL_TESTS_LIMIT = 50;

export async function getFailureCluster(
  db: DrizzleDB,
  clusterId: number,
  // `aiConfigured`, `ciRerunAvailable` and `flakeLabCiAvailable` are the signals
  // the next-step policy reads (`clusterNextStepSignals`, which the REST route and
  // the demo pass); the MCP callers omit them. `affectedTestsLimit` bounds the
  // listed affected tests, and `null` lists every one.
  opts: {
    aiConfigured?: boolean;
    ciRerunAvailable?: boolean;
    /** Whether a Flake Lab CI target can run a test's experiment. */
    flakeLabCiAvailable?: (testCaseId: number) => Promise<boolean>;
    now?: Date;
    affectedTestsLimit?: number | null;
  } = {},
) {
  const [cluster] = await db.select().from(failureClusters).where(eq(failureClusters.id, clusterId));
  if (!cluster) return null;

  const { affectedTestsLimit = CLUSTER_DETAIL_TESTS_LIMIT } = opts;
  const affectedTestsQuery = db
    .select({
      testCaseId: testCases.id,
      title: testCases.title,
      externalId: testCases.externalId,
      displayTitle: testCases.displayTitle,
      filePath: testCases.filePath,
      suitePath: testCases.suitePath,
      owner: testCases.owner,
      runCount: sql<number>`count(${testRunsCases.id})`,
      recentTestRunsCaseId: sql<number>`max(${testRunsCases.id})`,
    })
    .from(testRunsCases)
    .innerJoin(testCases, eq(testRunsCases.testCaseId, testCases.id))
    .where(eq(testRunsCases.failureClusterId, clusterId))
    .groupBy(
      testCases.id,
      testCases.title,
      testCases.externalId,
      testCases.displayTitle,
      testCases.filePath,
      testCases.suitePath,
      testCases.owner,
    )
    .orderBy(desc(sql`count(${testRunsCases.id})`))
    .$dynamic();

  const [[countRow], [lastRun], [firstSeenRun], [diag], [project], affectedTestCases, [latestOccurrence]] =
    await Promise.all([
      db
        .select({ affectedTests: sql<number>`count(distinct ${testRunsCases.testCaseId})` })
        .from(testRunsCases)
        .where(eq(testRunsCases.failureClusterId, clusterId)),

      db
        .select({ status: testRuns.status, startTime: testRuns.startTime, branch: testRuns.branch })
        .from(testRuns)
        .where(eq(testRuns.id, cluster.lastSeenRunId)),

      db
        .select({ startTime: testRuns.startTime, environmentId: testRuns.environmentId })
        .from(testRuns)
        .where(eq(testRuns.id, cluster.firstSeenRunId)),

      db
        .select()
        .from(failureDiagnoses)
        .where(and(eq(failureDiagnoses.clusterId, clusterId), eq(failureDiagnoses.scope, 'cluster'))),

      db
        .select({ id: projects.id, name: projects.name, label: projects.label, externalIdUrl: projects.externalIdUrl })
        .from(projects)
        .where(eq(projects.id, cluster.projectId)),

      affectedTestsLimit === null ? affectedTestsQuery : affectedTestsQuery.limit(affectedTestsLimit),

      // The cluster's latest occurrence: an execution in the last-seen run, so the
      // page can default its evidence and headline to the newest failure rather
      // than the highest execution id (which need not be the most recent run).
      db
        .select({ id: testRunsCases.id, testCaseId: testRunsCases.testCaseId })
        .from(testRunsCases)
        .where(and(eq(testRunsCases.failureClusterId, clusterId), eq(testRunsCases.testRunId, cluster.lastSeenRunId)))
        .orderBy(desc(testRunsCases.id))
        .limit(1),
    ]);

  // Which affected tests are currently quarantined — drives the "Quarantined"
  // chip and the per-test / "Quarantine all affected" actions on the page.
  const quarantinedIds = await getQuarantinedCaseIds(db, cluster.projectId);

  // Known-issue links pinned to this cluster (Jira / GitHub issue, etc.), and
  // whether a filing for it waits on the tracker or failed for good.
  // Newest first, so every reader that takes the first agrees with the known issue.
  const [links, filings, knownIssues] = await Promise.all([
    db.select().from(entityLinks).where(eq(entityLinks.failureClusterId, clusterId)).orderBy(desc(entityLinks.id)),
    clusterIssueFilings(db, [clusterId]),
    clusterKnownIssues(db, [clusterId]),
  ]);

  // The cluster's known issue — the newest tracker link, one rule for every
  // surface — and its status, which drives the ticket-done state (the reconcile
  // once the failure stopped).
  const knownIssue = knownIssues.get(clusterId) ?? null;
  const reconcileKnownIssue = knownIssue ? { key: knownIssue.key, statusCategory: knownIssue.statusCategory } : null;

  // The cluster's owner from the representative test's `piwi:owner` annotation
  // (the most-affected test wins). The server route adds the CODEOWNERS owner when
  // no annotation exists; the execution page resolves it the same way through
  // `getTestRunCase`'s `resolveOwner`.
  const annotationOwner = (affectedTestCases[0] as { owner?: string | null } | undefined)?.owner ?? null;
  const owner = annotationOwner
    ? { name: annotationOwner, source: 'annotation' as const }
    : (null as { name: string; source: 'annotation' | 'codeowners' } | null);

  // The project's 20 most recent runs, newest first: the frame of the occurrence
  // sparkline. Whether the failure goes on and the "still failing / quiet"
  // decision read their own runs (`clusterStateRunIds`).
  const seriesRuns: Array<{ id: number; startedAt: Date }> = await db
    .select({ id: testRuns.id, startedAt: testRuns.startTime })
    .from(testRuns)
    .where(and(eq(testRuns.projectId, cluster.projectId), notPrivateRun(testRuns.origin)))
    .orderBy(desc(testRuns.startTime), desc(testRuns.id))
    .limit(20);
  const seriesRunIds = seriesRuns.map((r) => r.id);
  const occurrenceRows =
    seriesRunIds.length > 0
      ? await db
          .select({ runId: testRunsCases.testRunId, occurrences: sql<number>`count(*)` })
          .from(testRunsCases)
          .where(and(eq(testRunsCases.failureClusterId, clusterId), inArray(testRunsCases.testRunId, seriesRunIds)))
          .groupBy(testRunsCases.testRunId)
      : [];
  const occurrencesByRun = new Map(occurrenceRows.map((r: any) => [r.runId, Number(r.occurrences)]));
  // Oldest first, one point per run with 0 where the cluster did not occur.
  const occurrenceSeries: OccurrenceSeriesPoint[] = seriesRuns
    .map((r) => ({ runId: r.id, startedAt: r.startedAt, occurrences: occurrencesByRun.get(r.id) ?? 0 }))
    .reverse();

  const quarantinedCount = await countQuarantinedClusterTests(db, cluster.projectId, clusterId);

  // A cluster that first failed in a deployed environment names the deploy it was first seen on.
  const firstFailingDeploy =
    firstSeenRun?.environmentId != null ? await clusterFirstFailingDeploy(db, cluster).catch(() => null) : null;

  // The runs since the last occurrence that could have shown the failure (the state line's frame); from them, whether
  // the failure goes on and the Done ticket to reconcile once it stopped: the rules the execution page follows too
  // (`clusterFailureGoesOn`).
  const stateRunIds = await clusterStateRunIds(
    db,
    cluster,
    lastRun?.branch ?? null,
    Number(countRow?.affectedTests ?? 0),
  );
  const goesOn = goesOnFromStateRuns(stateRunIds, cluster.lastSeenRunId);
  const ticketDoneKey = ticketReconcileKey(
    {
      status: cluster.status ?? 'open',
      fixVerification: cluster.fixVerification ?? null,
      snoozedUntil: cluster.snoozedUntil ?? null,
      snoozeMode: cluster.snoozeMode ?? null,
      knownIssue: reconcileKnownIssue,
    },
    { failureGoesOn: goesOn, now: opts.now },
  );

  // The cluster's diagnosed patch: whether it still applied at the verified fix's
  // commit decides both whether that fix is confirmed and the next step.
  const patchFacts = await getClusterPatchFacts(db, clusterId, {
    fixLandedRunId: cluster.fixLandedRunId,
    fixLandedAt: cluster.fixLandedAt,
  });

  const regressedSinceRunId =
    cluster.fixVerification === 'regressed' && cluster.fixLandedRunId != null
      ? await clusterRegressedSinceRunId(db, { ...cluster, fixLandedRunId: cluster.fixLandedRunId })
      : null;

  const clusterState: ClusterState = computeClusterState(
    {
      status: cluster.status ?? 'open',
      assignee: cluster.assignee ?? null,
      fixVerification: cluster.fixVerification ?? null,
      fixCommit: cluster.fixCommit ?? null,
      fixLandedRunId: cluster.fixLandedRunId ?? null,
      flakeEvidenceRunId: cluster.flakeEvidenceRunId ?? null,
      lastSeenRunId: cluster.lastSeenRunId,
      lastSeenAt: lastRun?.startTime ?? null,
      updatedAt: cluster.updatedAt ?? null,
      triageNote: cluster.triageNote ?? null,
      snoozedUntil: cluster.snoozedUntil ?? null,
      snoozeMode: cluster.snoozeMode ?? null,
      regressedSinceRunId,
      affectedTests: Number(countRow?.affectedTests ?? 0),
      quarantinedTests: quarantinedCount,
      knownIssue: reconcileKnownIssue,
      diagnosedPatchApplies: patchFacts.patchAppliesAtFix,
    },
    { runIdsNewestFirst: stateRunIds, failureGoesOn: goesOn, now: opts.now },
  );

  // The next-step policy runs on the cluster's latest occurrence: its locator
  // healing and error kind, plus the cluster's diagnosed patch and fix state.
  let healingFacts: HealingStepFacts = { hasHealingRecommendation: false, healingEditAvailable: false };
  let latestErrorKind: ReturnType<typeof parsePlaywrightError>['kind'] | null = null;
  let flakeLab: FlakeLabStepFacts | null = null;
  // The latest occurrence's stored error and steps also give the page its headline.
  let latestExec: { error: string | null; steps: unknown } | null = null;
  if (latestOccurrence?.id) {
    const [healing, [storedExec], latestSteps] = await Promise.all([
      getLocatorHealing(db, latestOccurrence.id).catch(() => null),
      db
        .select({
          error: testRunsCases.error,
          passedAfterFailure: testRunsCases.passedAfterFailure,
        })
        .from(testRunsCases)
        .where(eq(testRunsCases.id, latestOccurrence.id)),
      readStepsOf(db, latestOccurrence.id),
    ]);
    const execRow = storedExec ? { ...storedExec, steps: latestSteps } : undefined;
    latestExec = execRow ?? null;
    healingFacts = await getHealingStepFacts(db, cluster.projectId, healing);
    if (execRow?.error) {
      latestErrorKind = parsePlaywrightError(execRow.error, {
        stepParams: failingStepParams(
          Array.isArray(execRow.steps) ? (execRow.steps as Parameters<typeof failingStepParams>[0]) : null,
          execRow.error,
        ),
      }).kind;
    }
    // The latest occurrence passed after a failed attempt, or its test passed again after it
    // failed: the Flake Lab may hold the next step.
    const testCaseId = latestOccurrence.testCaseId;
    const retryPassed = Boolean(execRow?.passedAfterFailure);
    if (
      testCaseId != null &&
      (retryPassed || (await mayHaveFlakeSuspects(db, testCaseId).catch(() => false))) &&
      !(await isPassiveCapabilityDeclined(db, cluster.projectId, 'flake-lab'))
    ) {
      const ciAvailable = opts.flakeLabCiAvailable
        ? await opts.flakeLabCiAvailable(testCaseId).catch(() => false)
        : false;
      flakeLab = await getFlakeLabStepFacts(db, testCaseId, { ciAvailable, now: opts.now }).catch(() => null);
    }
  }

  const nextStep: NextStep = computeNextStep({
    status: cluster.status ?? 'open',
    clusterStatus: cluster.status ?? 'open',
    fixVerification: cluster.fixVerification ?? null,
    fixLandedRunId: cluster.fixLandedRunId ?? null,
    fixCommit: cluster.fixCommit ?? null,
    fixCommitUrl: await clusterFixCommitUrl(db, {
      projectId: cluster.projectId,
      status: cluster.status ?? 'open',
      fixCommit: cluster.fixCommit ?? null,
      fixLandedRunId: cluster.fixLandedRunId ?? null,
    }),
    ticketDoneKey,
    ...healingFacts,
    diagnosisCompleted: patchFacts.diagnosisCompleted,
    diagnosisSummary: patchFacts.summary,
    patchFile: patchFacts.patchFile,
    hasPatch: patchFacts.hasPatch,
    patchValidationStatus: patchFacts.patchValidationStatus,
    patchAppliesCleanly: patchFacts.patchAppliesCleanly,
    patchAppliesAtFix: patchFacts.patchAppliesAtFix,
    patchCheckedAtFix: patchFacts.patchCheckedAtFix,
    patchAppliesAtCheck: patchFacts.patchAppliesAtCheck,
    patchInCodeAtCheck: patchFacts.patchInCodeAtCheck,
    diagnosedAfterFix: patchFacts.diagnosedAfterFix,
    errorKind: latestErrorKind,
    aiConfigured: opts.aiConfigured ?? false,
    ciRerunAvailable: opts.ciRerunAvailable ?? false,
    flakeLab,
    clusterId,
    executionId: latestOccurrence?.id ?? null,
  });

  return {
    ...cluster,
    latestHeadline: clusterLatestHeadline(cluster, latestExec),
    affectedTests: Number(countRow?.affectedTests ?? 0),
    quarantinedTests: quarantinedCount,
    lastSeenRunStatus: lastRun?.status ?? null,
    lastSeenAt: lastRun?.startTime ?? null,
    firstSeenAt: firstSeenRun?.startTime ?? null,
    /**
     * For a cluster first seen in a deployed environment: the deploys between the last run of it where one of its
     * tests passed and the run it first failed in, the last one being its first failing deploy. Null otherwise.
     */
    firstFailingDeploy,
    latestTestRunsCaseId: latestOccurrence?.id ?? null,
    latestTestCaseId: latestOccurrence?.testCaseId ?? null,
    diagnosis: diag
      ? {
          status: diag.status,
          category: diag.category,
          confidence: diag.confidence,
          summary: diag.summary,
          provider: diag.provider,
        }
      : null,
    project: project ?? null,
    affectedTestCases: affectedTestCases.map((t: any) => ({
      testCaseId: t.testCaseId,
      title: t.title,
      filePath: t.filePath,
      suitePath: splitSuitePath(t.suitePath),
      owner: (t.owner as string | null) ?? null,
      runCount: Number(t.runCount),
      recentTestRunsCaseId: t.recentTestRunsCaseId,
      quarantined: quarantinedIds.has(t.testCaseId),
    })),
    links,
    knownIssue,
    issueFilingQueued: filings.queued.has(clusterId),
    issueFilingFailure: filings.failures.get(clusterId) ?? null,
    owner,
    failureGoesOn: goesOn,
    clusterState,
    occurrenceSeries,
    nextStep,
  };
}

export async function getClusterDiagnosis(db: DrizzleDB, clusterId: number) {
  const [diag] = await db
    .select()
    .from(failureDiagnoses)
    .where(and(eq(failureDiagnoses.clusterId, clusterId), eq(failureDiagnoses.scope, 'cluster')));
  const [cluster] = await db
    .select({ manualBaseCommit: failureClusters.manualBaseCommit })
    .from(failureClusters)
    .where(eq(failureClusters.id, clusterId));
  return {
    diagnosis: diag ?? null,
    manualBaseCommit: cluster?.manualBaseCommit ?? null,
  };
}

/**
 * The stored execution-scoped AI diagnosis for a single test-run case, if any.
 * Mirrors `getClusterDiagnosis` but keyed on the execution instead of a cluster,
 * so the test-run-case page can restore a diagnosis after a reload. Shared by the
 * server endpoint and the demo router so the two never drift.
 */
export async function getExecutionDiagnosis(db: DrizzleDB, testRunsCaseId: number) {
  const [diag] = await db
    .select()
    .from(failureDiagnoses)
    .where(and(eq(failureDiagnoses.testRunsCaseId, testRunsCaseId), eq(failureDiagnoses.scope, 'execution')));
  return { diagnosis: diag ?? null };
}

/**
 * Set a cluster's triage status, its note, or both. The status is kept unless
 * one is given, and so is the note: a string replaces it (empty clears it),
 * `null` clears it, and `appendLine` joins it below the note as it is stored
 * when the update runs (`appendedTriageNote`). Null for an invalid status or
 * note, a note given both ways, or a missing cluster.
 */
export async function patchClusterStatus(
  db: DrizzleDB,
  clusterId: number,
  status: string | undefined,
  triageNote?: string | null,
  appendLine?: string,
) {
  if (
    (status !== undefined && !isClusterStatus(status)) ||
    !isTriageNoteInput(triageNote) ||
    !isTriageLineInput(appendLine) ||
    (triageNote !== undefined && appendLine !== undefined)
  ) {
    return null;
  }

  const [cluster] = await db
    .select({ id: failureClusters.id })
    .from(failureClusters)
    .where(eq(failureClusters.id, clusterId));
  if (!cluster) return null;

  const note =
    appendLine !== undefined
      ? { triageNote: appendedTriageNote(appendLine) }
      : triageNote === undefined
        ? {}
        : { triageNote: triageNote?.trim() ? triageNote : null };
  await db
    .update(failureClusters)
    .set({ ...(status === undefined ? {} : { status }), ...note, updatedAt: new Date() })
    .where(eq(failureClusters.id, clusterId));

  const [updated] = await db.select().from(failureClusters).where(eq(failureClusters.id, clusterId));
  return { success: true, cluster: updated };
}

/**
 * Assign (or unassign) a cluster. The stored `assignee` overrides the owner the
 * row derives from the test annotation, and drives the *Mine* queue. An empty or
 * whitespace value clears the assignment.
 */
export async function patchClusterAssignee(db: DrizzleDB, clusterId: number, assignee?: string | null) {
  const [cluster] = await db
    .select({ id: failureClusters.id })
    .from(failureClusters)
    .where(eq(failureClusters.id, clusterId));
  if (!cluster) return null;

  const value = typeof assignee === 'string' && assignee.trim() ? assignee.trim() : null;
  await db
    .update(failureClusters)
    .set({ assignee: value, updatedAt: new Date() })
    .where(eq(failureClusters.id, clusterId));

  const [updated] = await db.select().from(failureClusters).where(eq(failureClusters.id, clusterId));
  return { success: true, cluster: updated };
}

/**
 * Snooze a cluster (hiding it from every inbox queue) or, with a null option,
 * unsnooze it. Snooze never touches `status` — a snoozed cluster is still open,
 * just out of sight until its deadline passes or (in "until it recurs" mode) a
 * new run adds an occurrence. Unsnoozing clears the "snoozed, back" marker too.
 */
export async function patchClusterSnooze(
  db: DrizzleDB,
  clusterId: number,
  option: SnoozeOption | null,
  now: Date = new Date(),
) {
  const [cluster] = await db
    .select({ id: failureClusters.id })
    .from(failureClusters)
    .where(eq(failureClusters.id, clusterId));
  if (!cluster) return null;

  const fields = option ? computeSnooze(option, now) : { snoozedUntil: null, snoozeMode: null };
  await db
    .update(failureClusters)
    .set({ ...fields, updatedAt: new Date() })
    .where(eq(failureClusters.id, clusterId));

  const [updated] = await db.select().from(failureClusters).where(eq(failureClusters.id, clusterId));
  return { success: true, cluster: updated };
}

/**
 * Quarantine every test currently in a cluster — the "quarantine the cluster's
 * tests" inbox action, applying the same exit-ramp quarantine the cluster page's
 * "Quarantine all affected" button uses, but keyed on the cluster so the inbox
 * need not carry the test-case ids. Idempotent per test.
 */
export async function quarantineClusterTests(
  db: DrizzleDB,
  clusterId: number,
  opts: { createdBy?: number | null; reason?: string } = {},
) {
  const [cluster] = await db
    .select({ id: failureClusters.id, projectId: failureClusters.projectId })
    .from(failureClusters)
    .where(eq(failureClusters.id, clusterId));
  if (!cluster) return null;

  const rows = await db
    .selectDistinct({ testCaseId: testRunsCases.testCaseId })
    .from(testRunsCases)
    .where(eq(testRunsCases.failureClusterId, clusterId));

  let quarantined = 0;
  for (const row of rows) {
    const { created } = await addQuarantine(db, cluster.projectId, row.testCaseId, {
      reason: opts.reason,
      source: 'manual',
      createdBy: opts.createdBy ?? null,
    });
    if (created) quarantined += 1;
  }
  return { success: true, projectId: cluster.projectId, tests: rows.length, quarantined };
}

/**
 * Release every test currently in a cluster from quarantine, through the same
 * per-test release the project's quarantine table applies. The quarantine rows
 * stay as history. A test that is not quarantined is left as it is.
 */
export async function releaseClusterTests(
  db: DrizzleDB,
  clusterId: number,
  opts: { reason?: string | null; actor?: HandbackActor } = {},
) {
  const [cluster] = await db
    .select({ id: failureClusters.id, projectId: failureClusters.projectId })
    .from(failureClusters)
    .where(eq(failureClusters.id, clusterId));
  if (!cluster) return null;

  const rows = await db
    .selectDistinct({ testCaseId: testRunsCases.testCaseId })
    .from(testRunsCases)
    .where(eq(testRunsCases.failureClusterId, clusterId));

  let released = 0;
  for (const row of rows) {
    const result = await releaseQuarantine(db, cluster.projectId, row.testCaseId, opts.reason ?? null, opts.actor);
    if (result.released) released += 1;
  }
  return { success: true, projectId: cluster.projectId, tests: rows.length, released };
}

/** A single bulk-triage action applied to a set of already-authorized clusters. */
export type BulkTriage =
  | { action: 'status'; status: string }
  | { action: 'assign'; assignee: string | null }
  | { action: 'snooze'; snooze: SnoozeOption | null };

/**
 * Apply one triage action to many clusters at once, sharing the validation the
 * single-cluster endpoints use. The caller has already narrowed `ids` to the
 * clusters the user may write. A status change keeps each cluster's triage
 * note. Returns null on an invalid status.
 */
export async function bulkTriageClusters(
  db: DrizzleDB,
  ids: number[],
  patch: BulkTriage,
  now: Date = new Date(),
): Promise<{ updated: number } | null> {
  if (ids.length === 0) return { updated: 0 };

  let set: Record<string, unknown>;
  if (patch.action === 'status') {
    if (!isClusterStatus(patch.status)) return null;
    set = { status: patch.status, updatedAt: new Date() };
  } else if (patch.action === 'assign') {
    const value = typeof patch.assignee === 'string' && patch.assignee.trim() ? patch.assignee.trim() : null;
    set = { assignee: value, updatedAt: new Date() };
  } else {
    const fields = patch.snooze ? computeSnooze(patch.snooze, now) : { snoozedUntil: null, snoozeMode: null };
    set = { ...fields, updatedAt: new Date() };
  }

  await db.update(failureClusters).set(set).where(inArray(failureClusters.id, ids));
  return { updated: ids.length };
}

export async function patchClusterBaseCommit(db: DrizzleDB, clusterId: number, commit?: string | null) {
  const [cluster] = await db
    .select({ id: failureClusters.id })
    .from(failureClusters)
    .where(eq(failureClusters.id, clusterId));
  if (!cluster) return null;

  const manualBaseCommit = typeof commit === 'string' && commit.trim() ? commit.trim() : null;
  await db
    .update(failureClusters)
    .set({ manualBaseCommit, updatedAt: new Date() })
    .where(eq(failureClusters.id, clusterId));

  const [updated] = await db.select().from(failureClusters).where(eq(failureClusters.id, clusterId));
  return { success: true, cluster: updated };
}

/**
 * Record the first bad commit a bisect found on a cluster, so it reaches the
 * fix plan (its endpoint, the Markdown export and `get_fix_plan`). Null when
 * the cluster does not exist. The commit URL is derived when the plan is read.
 */
export async function recordClusterBisect(
  db: DrizzleDB,
  clusterId: number,
  result: BisectResult,
): Promise<BisectedCommit | null> {
  const bisectedCommit: BisectedCommit = { ...result, commitUrl: null };
  const updated = await db
    .update(failureClusters)
    .set({ bisectResult: bisectedCommit, updatedAt: new Date() })
    .where(eq(failureClusters.id, clusterId))
    .returning({ id: failureClusters.id });
  return updated.length ? bisectedCommit : null;
}

export async function extractClusterCases(
  db: DrizzleDB,
  clusterId: number,
  testCaseIds: number[],
  triageNote?: string,
) {
  if (!testCaseIds || !Array.isArray(testCaseIds) || testCaseIds.length === 0) {
    return null;
  }

  const split = await splitFailureCluster(db, clusterId, testCaseIds, triageNote);
  if (!split) return null;

  if (split.clusterId != null) {
    // Appended to the note as stored, so an edit made meanwhile is kept.
    const line = `Moved ${split.testCount} test${split.testCount === 1 ? '' : 's'} to cluster #${split.clusterId}.`;
    await db
      .update(failureClusters)
      .set({ triageNote: appendedTriageNote(line), updatedAt: new Date() })
      .where(eq(failureClusters.id, clusterId));
  }

  const [remaining] = await db
    .select({ occurrences: failureClusters.occurrences })
    .from(failureClusters)
    .where(eq(failureClusters.id, clusterId));
  return {
    success: true,
    extractedCount: split.testCount,
    remainingOccurrences: remaining?.occurrences ?? 0,
    clusterId: split.clusterId,
  };
}

/** How `getOpenFailureClusters` treats the clusters seen only in developers' own runs (`seenOnlyLocallySql`). */
export interface OpenClustersOptions {
  /** `exclude` leaves them out, as Home's inbox asks by default; `include` (the default here) keeps them. */
  localOnly?: 'include' | 'exclude';
}

/**
 * SQL: the failure cluster was seen in developers' own runs (`LOCAL_RUN_ORIGINS`: their machine, the desktop app, an
 * editor) and never in CI (`CI_RUN_ORIGINS`), in a project that runs in CI. A project with no CI run keeps every
 * cluster. The projects that run in CI are read once per query; a cluster CI saw stops at its first CI execution.
 */
function seenOnlyLocallySql(): SQL {
  const runsInCi = sql`SELECT ${projects.id} FROM ${projects} WHERE EXISTS (SELECT 1 FROM ${testRuns} WHERE ${testRuns.projectId} = ${projects.id} AND ${runOriginIn(testRuns.origin, CI_RUN_ORIGINS)})`;
  const seenIn = (origins: readonly RunOriginKind[]) =>
    sql`EXISTS (SELECT 1 FROM ${testRunsCases} INNER JOIN ${testRuns} ON ${testRuns.id} = ${testRunsCases.testRunId} WHERE ${testRunsCases.failureClusterId} = ${failureClusters.id} AND ${runOriginIn(testRuns.origin, origins)})`;
  return sql`(${failureClusters.projectId} IN (${runsInCi}) AND NOT ${seenIn(CI_RUN_ORIGINS)} AND ${seenIn(LOCAL_RUN_ORIGINS)})`;
}

/** The open, not snoozed clusters of `scope`, those seen only locally left out with `localOnly: 'exclude'`. */
function openClustersWhere(scope: ProjectScope, now: Date, localOnly: 'include' | 'exclude'): SQL | undefined {
  const allowed = scope === 'all' ? 'all' : [...scope];
  if (allowed !== 'all' && allowed.length === 0) return undefined;
  // Open, and not currently snoozed (null deadline, or a deadline already past —
  // which is how an "until it recurs" wake and an expired timed snooze both read).
  const notSnoozed = or(isNull(failureClusters.snoozedUntil), lte(failureClusters.snoozedUntil, now));
  return and(
    eq(failureClusters.status, 'open'),
    notSnoozed,
    ...(allowed === 'all' ? [] : [inArray(failureClusters.projectId, allowed)]),
    ...(localOnly === 'exclude' ? [sql`NOT ${seenOnlyLocallySql()}`] : []),
  );
}

/** How many open, not snoozed clusters of `scope` were seen only in developers' own runs (`seenOnlyLocallySql`). */
export async function countLocalOnlyClusters(
  db: DrizzleDB,
  scope: ProjectScope = 'all',
  now: Date = new Date(),
): Promise<number> {
  const where = openClustersWhere(scope, now, 'include');
  if (!where) return 0;
  const [row] = await db
    .select({ n: sql<number>`count(*)` })
    .from(failureClusters)
    .where(and(where, seenOnlyLocallySql()));
  return Number(row?.n ?? 0);
}

/**
 * Open failure clusters across every project the caller can see, newest first
 * by last seen — the Home failure inbox. Each row carries everything the inbox
 * queues and rows need in one pass (no N+1): the fields `describeCluster` names
 * a cluster from, the owning project, the affected-test count, first/last seen,
 * the annotation owner (the most-affected test wins, mirroring `getFailureCluster`)
 * and any assignee, a one-line cause hint, the pinned known-issue link, the
 * regression / fix-didn't-hold / quarantine-readiness / merge-suggestion signals
 * the queues filter on, and the snooze state.
 *
 * Currently-snoozed clusters are excluded (they leave every queue until the
 * deadline passes); an "until it recurs" snooze that has recurred returns here
 * with `snoozeMode` still set and `snoozedUntil` cleared, so the card can badge
 * it "snoozed, back".
 */
export async function getOpenFailureClusters(
  db: DrizzleDB,
  scope: ProjectScope = 'all',
  limit = 50,
  now: Date = new Date(),
  options: OpenClustersOptions = {},
): Promise<OpenFailureCluster[]> {
  const localOnly = options.localOnly ?? 'include';
  const where = openClustersWhere(scope, now, localOnly);
  if (!where) return [];

  const clusters: any[] = await db
    .select({
      id: failureClusters.id,
      projectId: failureClusters.projectId,
      title: failureClusters.title,
      signature: failureClusters.signature,
      errorType: failureClusters.errorType,
      selector: failureClusters.selector,
      sampleError: failureClusters.sampleError,
      status: failureClusters.status,
      firstSeenRunId: failureClusters.firstSeenRunId,
      lastSeenRunId: failureClusters.lastSeenRunId,
      occurrences: failureClusters.occurrences,
      assignee: failureClusters.assignee,
      fixVerification: failureClusters.fixVerification,
      fixCommit: failureClusters.fixCommit,
      snoozedUntil: failureClusters.snoozedUntil,
      snoozeMode: failureClusters.snoozeMode,
    })
    .from(failureClusters)
    .where(where)
    .orderBy(...newestRunFirst(failureClusters.lastSeenRunId))
    .limit(Math.min(200, Math.max(1, limit)));

  if (clusters.length === 0) return [];

  const clusterIds: number[] = clusters.map((c) => c.id);
  const projectIds: number[] = [...new Set(clusters.map((c) => c.projectId))];
  const seenRunIds: number[] = [
    ...new Set(clusters.flatMap((c) => [c.lastSeenRunId, c.firstSeenRunId]).filter((id) => id != null)),
  ];

  const [projectRows, counts, seenRuns, ownerRows, issueChips, regressionRows, mergeRows, localOnlyRows] =
    await Promise.all([
      db
        .select({ id: projects.id, name: projects.name, label: projects.label, defaultBranch: projects.defaultBranch })
        .from(projects)
        .where(inArray(projects.id, projectIds)),

      db
        .select({
          clusterId: testRunsCases.failureClusterId,
          affectedTests: sql<number>`count(distinct ${testRunsCases.testCaseId})`,
        })
        .from(testRunsCases)
        .where(inArray(testRunsCases.failureClusterId, clusterIds))
        .groupBy(testRunsCases.failureClusterId),

      db
        .select({
          id: testRuns.id,
          status: testRuns.status,
          startTime: testRuns.startTime,
          branch: testRuns.branch,
          metadata: testRuns.metadata,
        })
        .from(testRuns)
        .where(inArray(testRuns.id, seenRunIds)),

      // One row per (cluster, test): the most-affected test names the cluster when
      // the sample error has no frame and supplies the `piwi:owner` annotation. The
      // test-case ids also feed the quarantine-readiness cross-reference below.
      db
        .select({
          clusterId: testRunsCases.failureClusterId,
          testCaseId: testCases.id,
          filePath: testCases.filePath,
          owner: testCases.owner,
          runCount: sql<number>`count(${testRunsCases.id})`,
        })
        .from(testRunsCases)
        .innerJoin(testCases, eq(testRunsCases.testCaseId, testCases.id))
        .where(inArray(testRunsCases.failureClusterId, clusterIds))
        .groupBy(testRunsCases.failureClusterId, testCases.id, testCases.filePath, testCases.owner),

      clusterIssueChips(db, clusterIds),

      // Clusters that ever regressed (passed in baseline, then failed) and on which
      // branch — paired below with the cluster's last-seen branch to decide whether
      // it is a regression still failing on the default branch.
      db
        .select({ clusterId: testRunsCases.failureClusterId, branch: testRuns.branch })
        .from(testRunsCases)
        .innerJoin(testRuns, eq(testRuns.id, testRunsCases.testRunId))
        .where(and(inArray(testRunsCases.failureClusterId, clusterIds), eq(testRunsCases.isNewRegression, 1)))
        .groupBy(testRunsCases.failureClusterId, testRuns.branch),

      // Pending merge suggestions touching any of these clusters.
      db
        .select({ a: clusterMergeSuggestions.clusterAId, b: clusterMergeSuggestions.clusterBId })
        .from(clusterMergeSuggestions)
        .where(
          and(
            eq(clusterMergeSuggestions.status, 'pending'),
            or(
              inArray(clusterMergeSuggestions.clusterAId, clusterIds),
              inArray(clusterMergeSuggestions.clusterBId, clusterIds),
            ),
          ),
        ),

      // The clusters listed that were seen only locally; none once `exclude` left them out.
      localOnly === 'include'
        ? db
            .select({ id: failureClusters.id })
            .from(failureClusters)
            .where(and(inArray(failureClusters.id, clusterIds), seenOnlyLocallySql()))
        : Promise.resolve([] as Array<{ id: number }>),
    ]);

  const localOnlyIds = new Set(localOnlyRows.map((r: { id: number }) => r.id));
  const projectById = new Map(projectRows.map((p: any) => [p.id, p]));
  // Each project's default branch, as the project pages resolve it with no network call.
  const defaultBranches = await resolveStoredDefaultBranches(db, projectRows);

  const affectedById = new Map(counts.map((c: any) => [c.clusterId, Number(c.affectedTests)]));
  const runById = new Map(
    seenRuns.map((r: any) => [
      r.id,
      { status: r.status, startTime: r.startTime, branch: r.branch, incident: readRunIncident(r.metadata) },
    ]),
  );

  // The clusters an environment incident opened that failed again in a run that
  // counts and is no incident: each is a failure of its own from then on.
  const openedByIncident = clusters
    .filter((c) => (runById.get(c.firstSeenRunId) as { incident?: unknown } | undefined)?.incident)
    .map((c) => c.id);
  const recurredRows: Array<{ clusterId: number | null }> = openedByIncident.length
    ? await db
        .selectDistinct({ clusterId: testRunsCases.failureClusterId })
        .from(testRunsCases)
        .innerJoin(testRuns, eq(testRuns.id, testRunsCases.testRunId))
        .where(
          and(
            inArray(testRunsCases.failureClusterId, openedByIncident),
            eligibleRunSql('cluster-occurrences'),
            sql`NOT ${incidentRunSql(testRuns.metadata)}`,
          ),
        )
    : [];
  const recurredAfterIncident = new Set(recurredRows.map((r) => r.clusterId));

  // Keep the most-affected test per cluster for the name fallback and owner, and
  // collect every affected test-case id per cluster for the quarantine lookup.
  const repByCluster = new Map<
    number,
    { testCaseId: number; filePath: string | null; owner: string | null; runCount: number }
  >();
  const caseIdsByCluster = new Map<number, number[]>();
  for (const row of ownerRows as any[]) {
    const prev = repByCluster.get(row.clusterId);
    if (!prev || Number(row.runCount) > prev.runCount) {
      repByCluster.set(row.clusterId, {
        testCaseId: row.testCaseId,
        filePath: row.filePath ?? null,
        owner: row.owner ?? null,
        runCount: Number(row.runCount),
      });
    }
    const list = caseIdsByCluster.get(row.clusterId) ?? [];
    list.push(row.testCaseId);
    caseIdsByCluster.set(row.clusterId, list);
  }

  // The needs-ticket age threshold per project, from each binding (default 2 days).
  const bindingRows = await db
    .select({ projectId: projectIntegrations.projectId, policies: projectIntegrations.policies })
    .from(projectIntegrations)
    .where(inArray(projectIntegrations.projectId, projectIds));
  const needsTicketDaysByProject = new Map<number, number>();
  for (const row of bindingRows as any[]) {
    needsTicketDaysByProject.set(
      row.projectId,
      resolveProjectIntegration({ policies: row.policies }).policies.needsTicketAfterDays,
    );
  }

  // The branches each cluster regressed on.
  const regressionBranchesByCluster = new Map<number, Set<string>>();
  for (const row of regressionRows as any[]) {
    if (row.branch == null) continue;
    const set = regressionBranchesByCluster.get(row.clusterId) ?? new Set<string>();
    set.add(row.branch);
    regressionBranchesByCluster.set(row.clusterId, set);
  }

  // A cluster last seen on the default branch with no new regression of its own there may go on from another one:
  // its most-affected test regressed there first, in the same Playwright project, then failed with another error.
  const startOf = (runId: number): number =>
    (runById.get(runId) as { startTime: Date } | undefined)?.startTime.getTime() ?? -Infinity;
  const followed = clusters.flatMap((c) => {
    const branch = (runById.get(c.lastSeenRunId) as { branch: string | null } | undefined)?.branch ?? null;
    const testCaseId = repByCluster.get(c.id)?.testCaseId;
    return branch != null &&
      branch === defaultBranches.get(c.projectId) &&
      testCaseId != null &&
      !regressionBranchesByCluster.get(c.id)?.has(branch)
      ? [{ clusterId: c.id, branch, testCaseId, firstSeen: startOf(c.firstSeenRunId) }]
      : [];
  });
  if (followed.length > 0) {
    const followedTests = [...new Set(followed.map((c) => c.testCaseId))];
    const [flagged, failedIn] = await Promise.all([
      db
        .select({
          testCaseId: testRunsCases.testCaseId,
          browserName: testRunsCases.browserName,
          branch: testRuns.branch,
          startTime: testRuns.startTime,
        })
        .from(testRunsCases)
        .innerJoin(testRuns, eq(testRuns.id, testRunsCases.testRunId))
        .where(and(sql`${testRunsCases.isNewRegression} = 1`, inArray(testRunsCases.testCaseId, followedTests))),
      db
        .selectDistinct({
          clusterId: testRunsCases.failureClusterId,
          testCaseId: testRunsCases.testCaseId,
          browserName: testRunsCases.browserName,
        })
        .from(testRunsCases)
        .where(
          inArray(
            testRunsCases.failureClusterId,
            followed.map((c) => c.clusterId),
          ),
        ),
    ]);
    for (const { clusterId, branch, testCaseId, firstSeen } of followed) {
      const goesOn = flagged.some(
        (row) =>
          row.testCaseId === testCaseId &&
          row.branch === branch &&
          row.startTime.getTime() < firstSeen &&
          failedIn.some(
            (f) => f.clusterId === clusterId && f.testCaseId === testCaseId && f.browserName === row.browserName,
          ),
      );
      if (goesOn) regressionBranchesByCluster.set(clusterId, new Set([branch]));
    }
  }

  const mergeSuggestionClusterIds = new Set<number>();
  for (const row of mergeRows as any[]) {
    if (row.a != null) mergeSuggestionClusterIds.add(row.a);
    if (row.b != null) mergeSuggestionClusterIds.add(row.b);
  }

  // Quarantine readiness per project — reuse the exit-ramp streak engine. Only
  // the projects present here are scanned; the map is test-case id → readiness.
  const quarantineByProject = new Map<number, { active: Set<number>; ready: Set<number> }>();
  await Promise.all(
    projectIds.map(async (projectId) => {
      const { entries } = await listQuarantine(db, projectId);
      const active = new Set<number>();
      const ready = new Set<number>();
      for (const entry of entries) {
        active.add(entry.testCaseId);
        if (entry.releaseProposed && !entry.releaseDismissed) ready.add(entry.testCaseId);
      }
      quarantineByProject.set(projectId, { active, ready });
    }),
  );

  return clusters.map((c): OpenFailureCluster => {
    const project = projectById.get(c.projectId);
    const run = runById.get(c.lastSeenRunId) as { status: string; startTime: Date; branch: string | null } | undefined;
    const firstRun = runById.get(c.firstSeenRunId) as
      | { startTime: Date; incident: ReturnType<typeof readRunIncident> }
      | undefined;
    const rep = repByCluster.get(c.id);

    // A regression still failing on the default branch: last seen there, and it
    // began as a regression (passed in baseline) on that same branch.
    const effectiveDefault = defaultBranches.get(c.projectId);
    const regressionOnDefault =
      effectiveDefault != null &&
      run?.branch === effectiveDefault &&
      !!regressionBranchesByCluster.get(c.id)?.has(effectiveDefault);

    // Quarantine readiness: a quarantined member test is ready to release when its
    // streak has cleared the threshold, or the cluster's fix has verified as held
    // (its failures stopped) — either way the quarantine is safe to lift.
    const quarantine = quarantineByProject.get(c.projectId);
    const caseIds = caseIdsByCluster.get(c.id) ?? [];
    const fixHeld = c.fixVerification === 'stopped-failing' || c.fixVerification === 'diagnosis-verified';
    const quarantinedCount = quarantine ? caseIds.filter((id) => quarantine.active.has(id)).length : 0;
    const quarantineReadyCount = quarantine
      ? caseIds.filter((id) => quarantine.active.has(id) && (fixHeld || quarantine.ready.has(id))).length
      : 0;

    return {
      id: c.id,
      projectId: c.projectId,
      projectName: project?.name ?? `Project ${c.projectId}`,
      projectLabel: project?.label ?? null,
      title: c.title ?? null,
      signature: c.signature,
      errorType: c.errorType ?? null,
      selector: c.selector ?? null,
      sampleError: c.sampleError ?? null,
      filePath: rep?.filePath ?? null,
      status: c.status,
      affectedTests: affectedById.get(c.id) ?? 0,
      occurrences: c.occurrences ?? 0,
      firstSeenAt: firstRun?.startTime ?? null,
      lastSeenAt: run?.startTime ?? null,
      lastSeenRunId: c.lastSeenRunId,
      lastSeenRunStatus: run?.status ?? null,
      owner: rep?.owner ? { name: rep.owner, source: 'annotation' } : null,
      assignee: c.assignee ?? null,
      issueLink: issueChips.get(c.id)?.issueLink ?? null,
      topClue: clusterClue(c),
      fixVerification: c.fixVerification ?? null,
      fixIdentified: c.fixVerification === 'regressed' && c.fixCommit != null,
      regressionOnDefault,
      onDefaultBranch: effectiveDefault != null && run?.branch === effectiveDefault,
      hasKnownIssue: issueChips.get(c.id)?.tracked ?? false,
      needsTicketAfterDays: needsTicketDaysByProject.get(c.projectId) ?? DEFAULT_NEEDS_TICKET_AFTER_DAYS,
      quarantinedCount,
      quarantineReadyCount,
      mergeSuggestionPending: mergeSuggestionClusterIds.has(c.id),
      snoozedUntil: c.snoozedUntil ?? null,
      snoozeMode: c.snoozeMode ?? null,
      seenOnlyLocally: localOnlyIds.has(c.id),
      incidentRun:
        firstRun?.incident && !recurredAfterIncident.has(c.id)
          ? {
              runId: c.firstSeenRunId,
              reason: firstRun.incident.reason,
              host: firstRun.incident.host,
              startedAt: firstRun.startTime ?? null,
            }
          : null,
    };
  });
}

// ─── getClusterOccurrenceTrend ───────────────────────────────────

/** How far back a cluster's occurrence trend reaches by default. */
export const CLUSTER_TREND_DEFAULT_DAYS = 90;

export interface ClusterOccurrenceTrend {
  clusterId: number;
  /** Days one bucket spans (1 daily, 7 weekly, 30 for calendar months). */
  bucketDays: number;
  /** Failing executions of the cluster, and the distinct tests behind them, per UTC bucket. */
  buckets: Array<{ date: string; occurrences: number; tests: number }>;
  /** When the fix landed (every affected test passed again); null while none has. */
  fixLandedAt: string | null;
  /** Something identified the fix; without it, the failure only stopped at `fixLandedAt`. */
  fixIdentified: boolean;
  /** The first occurrence after the fix, when the fix did not hold. */
  regressedAt: string | null;
}

/** The start of a `days`-day trend window ending at `now`: the UTC start of its first day. */
export function clusterTrendStart(now: number, days: number): number {
  return Date.parse(`${new Date(now - (days - 1) * 86_400_000).toISOString().slice(0, 10)}T00:00:00Z`);
}

/**
 * A cluster's occurrences over time: its failing executions per UTC day, week
 * or month over the last `days` days (lab runs left out), with the moment
 * its fix landed and the first occurrence after it, if the fix regressed.
 */
export async function getClusterOccurrenceTrend(
  db: DrizzleDB,
  clusterId: number,
  options: { days?: number; now?: number } = {},
): Promise<ClusterOccurrenceTrend> {
  const [cluster] = await db
    .select({
      id: failureClusters.id,
      fixLandedAt: failureClusters.fixLandedAt,
      fixIdentified: failureClusters.fixIdentified,
    })
    .from(failureClusters)
    .where(eq(failureClusters.id, clusterId));
  if (!cluster) throw new Error('Failure cluster not found');
  const days = Math.min(3650, Math.max(1, Math.round(options.days ?? CLUSTER_TREND_DEFAULT_DAYS)));
  const now = options.now ?? Date.now();
  const from = clusterTrendStart(now, days);

  const rows: Array<{ testCaseId: number; startTime: Date; metadata: unknown }> = await db
    .select({ testCaseId: testRunsCases.testCaseId, startTime: testRuns.startTime, metadata: testRuns.metadata })
    .from(testRunsCases)
    .innerJoin(testRuns, eq(testRunsCases.testRunId, testRuns.id))
    .where(and(eq(testRunsCases.failureClusterId, clusterId), gte(testRuns.startTime, new Date(from))));

  const buckets = makeTimeBuckets(from, now + 1, 'auto');
  const tally = new Map<string, { occurrences: number; tests: Set<number> }>();
  const fixMs = cluster.fixLandedAt ? new Date(cluster.fixLandedAt).getTime() : null;
  let regressedMs: number | null = null;
  for (const row of rows) {
    if (isLabRun(row.metadata)) continue;
    const at = new Date(row.startTime).getTime();
    if (fixMs !== null && at > fixMs && (regressedMs === null || at < regressedMs)) regressedMs = at;
    const key = buckets.keyFor(at);
    if (!key) continue;
    const t = tally.get(key) ?? { occurrences: 0, tests: new Set<number>() };
    t.occurrences += 1;
    t.tests.add(row.testCaseId);
    tally.set(key, t);
  }
  return {
    clusterId,
    bucketDays: buckets.bucketDays,
    buckets: buckets.keys.map((date) => ({
      date,
      occurrences: tally.get(date)?.occurrences ?? 0,
      tests: tally.get(date)?.tests.size ?? 0,
    })),
    fixLandedAt: fixMs !== null ? new Date(fixMs).toISOString() : null,
    fixIdentified: cluster.fixIdentified === true,
    regressedAt: regressedMs !== null ? new Date(regressedMs).toISOString() : null,
  };
}

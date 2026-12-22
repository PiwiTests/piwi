/**
 * Post a finished run's verdict back to the pull request that triggered it.
 *
 * This is the one place a run's analysis reaches a developer without them
 * opening the dashboard, so it carries the things only Piwi knows: which
 * failures are *new* versus already broken, the failure clusters behind them,
 * the locator to use instead of the one that broke, and the CI minutes the run
 * wasted.
 *
 * Every step is best-effort. The run is already stored by the time this runs;
 * a missing token, a closed pull request or an SCM outage must never turn into
 * an ingest error, so failures are logged and swallowed.
 *
 * The analysis the comment reads (the scenario gaps, change coverage and fix
 * verification) runs for every finished run, posted or not
 * (`analyzeFinishedRunInBackground`); the posting reads its result.
 */
import { testTextLabel } from '#shared/utils/test-label';
import { finalAttempts, flakyFinalAttempts, testKey, testOutcomes } from '#shared/utils/test-counts';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { notPrivateRun } from '#shared/run-eligibility';
import {
  bugReports,
  failureClusters,
  prFeedbackPosts,
  projects,
  testCases,
  testRuns,
  testRunsCases,
} from '../../database/schema';
import { feedbackNameScope, getPrFeedbackSettings } from './pr-feedback-settings';
import { createKeyedLock } from '../keyed-lock';
import { pendingStatuses, postClosingStatus, storedRunStatus, type StatusTarget } from './pending-status';
import { createFeedbackProvider } from './index';
import { checkRunPublisher } from './github-app';
import type { ScmPostedComment, ScmProvider } from './ScmProvider';
import { normalizeGitUrl } from './git-url';
import { getLocatorHealingBatch } from '../locator-healing';
import { mapHealActionsByCluster } from '../heal/lookup';
import { getClusterKnownIssues } from '../integrations/known-issue';
import { resolveOwners } from './ownership';
import { resolveDefaultBranch } from './default-branch';
import { resolveRunBranch } from '../run-branch';
import { verifyClusterFixes } from '../fix-verification';
import { computeRunInsights } from '#shared/handlers/run-insights';
import { getProjectFlakyTests } from '#shared/handlers/projects';
import { getQuarantinedCaseIds } from '#shared/handlers/quarantine';
import {
  buildChangeCoverageStatus,
  changeCoverageStatusUrl,
  hasChangeCoverage,
  buildCheckAnnotations,
  buildCheckRunOutput,
  buildCommitStatus,
  buildPrComment,
  checkRunConclusion,
  isQuietRun,
  prCommentMarker,
  PR_COMMENT_MARKER,
  PR_EXCERPT_MAX,
  runHeadCommit,
  runOutcome,
  runSuite,
  withSuite,
  type PrChangeCoverage,
  type PrFeedbackSettings,
  type PrLocatorBreaks,
  type PrFailureEntry,
  type PrSummaryInput,
} from '#shared/pr-feedback';
import { computeRunChangeCoverage, type RunChangeCoverage } from './change-coverage';
import {
  hasLaterPostOnCommit,
  hasNewerPostOnPullRequest,
  previousPostedOutcome,
  recordedCommentIds,
  readPrFeedbackPost,
  recordPrFeedbackPost,
  runPrNumber,
  type PullRequestRun,
} from './pr-feedback-posts';
import { computeScenarioGaps } from '#shared/handlers/scenario-gaps';
import { resolveProjectStates } from '#shared/handlers/capabilities';
import { resolveRunBranchTagFromStored } from '../graph-ingest';
import { withProjectGraphLock } from '../project-graph-lock';
import type { VerifiedFix } from '../fix-verification';
import type { RunMetadata } from '../run-json-types';
import type { DbClient } from '../../database';
import type { FilterDetails, TestMetadata } from '#shared/types';
import { isExpectedFailurePassed, looksFixedTests } from '#shared/status-classify';
import { errorExcerpt } from '#shared/notification-events';
import { caseHeadline } from '#shared/failure-verdict';
import { locksHeldAcrossShards } from '#shared/lock-overlap';
import { runClosedFindings, runFindingsNovelty } from '#shared/handlers/resource-findings';
import { isLeak } from '#shared/resource-fingerprint.mjs';
import { publicSiteUrl } from '#shared/site-url';

const FAIL_STATUSES = ['failed', 'timedOut', 'timedout'];

/** The longest error a check run annotation carries. */
const ANNOTATION_ERROR_MAX = 2000;

/** Recent default-branch runs scanned to decide whether a failure is already flaky there. */
const DEFAULT_BRANCH_FLAKY_RUNS = 50;

interface CaseRow {
  id: number;
  testCaseId: number;
  status: string;
  expectedStatus: string | null;
  testMeta: unknown;
  retries: number | null;
  repeatEachIndex: number;
  browserName: string | null;
  duration: number | null;
  wastedTimeMs: number | null;
  error: string | null;
  failureClusterId: number | null;
  title: string;
  externalId: string | null;
  displayTitle: string | null;
  filePath: string;
  tags: unknown;
  owner: string | null;
  locks: unknown;
  shardIndex: number | null;
  startedAt: number | null;
  line: number | null;
}

/**
 * Turn the run's failing executions into comment entries, split by whether the
 * baseline was already failing them. Locator suggestions are resolved in one
 * batch and only for the failures actually listed.
 */
async function buildFailureEntries(
  db: DbClient,
  projectId: number,
  rows: CaseRow[],
  newRegressionIds: Set<number>,
  defaultBranchFlaky: Map<number, { branch: string; flakinessScore: number }>,
): Promise<{ newRegressions: PrFailureEntry[]; preExisting: PrFailureEntry[] }> {
  const clusterIds = [...new Set(rows.map((r) => r.failureClusterId).filter((id): id is number => id != null))];
  const clusterSignatures = new Map<number, string>();
  if (clusterIds.length > 0) {
    const clusterRows = await db
      .select({ id: failureClusters.id, signature: failureClusters.signature })
      .from(failureClusters)
      .where(inArray(failureClusters.id, clusterIds));
    for (const cluster of clusterRows) clusterSignatures.set(cluster.id, cluster.signature);
  }

  const healing = await getLocatorHealingBatch(
    db,
    rows.map((r) => r.id),
  ).catch(() => new Map());

  // Falls back to CODEOWNERS when a test carries no `piwi:owner`, so a comment
  // can name the owning team on a suite nobody has annotated.
  const owners = await resolveOwners(db, projectId, rows).catch(() => new Map());

  // A locator that broke here may already have an auto-heal PR open (it broke on
  // the default branch too); cross-link it rather than sending someone to fix it
  // twice. Keyed by cluster — stable across the two runs, where execution ids differ.
  const healByCluster = await mapHealActionsByCluster(db, projectId).catch(() => new Map());

  // The tracker issue each failing cluster is already known by, so the comment
  // can say "tracked in PROJ-123" per failure.
  const knownIssues = await getClusterKnownIssues(db, clusterIds).catch(() => new Map());

  const toEntry = (row: CaseRow): PrFailureEntry => {
    const heal = row.failureClusterId != null ? healByCluster.get(row.failureClusterId) : undefined;
    const issue = row.failureClusterId != null ? knownIssues.get(row.failureClusterId) : undefined;
    return {
      title: testTextLabel(row),
      filePath: row.filePath,
      headline: caseHeadline(row)?.headline ?? null,
      errorExcerpt: errorExcerpt(row.error, PR_EXCERPT_MAX) ?? null,
      executionId: row.id,
      line: row.line,
      clusterId: row.failureClusterId,
      clusterSignature: row.failureClusterId ? (clusterSignatures.get(row.failureClusterId) ?? null) : null,
      suggestedLocator: healing.get(row.id)?.recommendation?.recommended?.locator ?? null,
      healPrNumber: heal?.prNumber ?? null,
      healPrUrl: heal?.prUrl ?? null,
      tags: Array.isArray(row.tags) ? (row.tags as string[]) : null,
      owner: owners.get(row)?.owner ?? row.owner,
      flakyOnDefaultBranch: defaultBranchFlaky.get(row.testCaseId) ?? null,
      issue: issue ? { key: issue.key, url: issue.url } : null,
    };
  };

  const newRegressions: PrFailureEntry[] = [];
  const preExisting: PrFailureEntry[] = [];
  for (const row of rows) {
    (newRegressionIds.has(row.id) ? newRegressions : preExisting).push(toEntry(row));
  }
  return { newRegressions, preExisting };
}

/**
 * The tests a check run annotates, once each: the failing ones, then the flaky
 * ones that did not also fail in another repetition.
 */
function annotatedTestsOf<T extends CaseRow>(failing: T[], flaky: T[]): Array<{ row: T; flaky: boolean }> {
  const seen = new Set<string>();
  const once = (row: T) => {
    const key = testKey(row);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
  return [
    ...failing.filter(once).map((row) => ({ row, flaky: false })),
    ...flaky.filter(once).map((row) => ({ row, flaky: true })),
  ];
}

/**
 * Build the summary for a finished run. Exported so the gate endpoint and the
 * tests can read the same numbers the comment shows.
 */
export async function buildRunPrSummary(
  db: DbClient,
  runId: number,
  siteUrl: string,
  fixedClusters: VerifiedFix[] = [],
): Promise<PrSummaryInput | null> {
  const [run] = await db.select().from(testRuns).where(eq(testRuns.id, runId));
  if (!run) return null;

  const [project] = await db.select().from(projects).where(eq(projects.id, run.projectId));
  if (!project) return null;

  const caseRows: CaseRow[] = await db
    .select({
      id: testRunsCases.id,
      testCaseId: testRunsCases.testCaseId,
      status: testRunsCases.status,
      expectedStatus: testRunsCases.expectedStatus,
      testMeta: testRunsCases.testMeta,
      retries: testRunsCases.retries,
      passedAfterFailure: testRunsCases.passedAfterFailure,
      repeatEachIndex: testRunsCases.repeatEachIndex,
      browserName: testRunsCases.browserName,
      duration: testRunsCases.duration,
      wastedTimeMs: testRunsCases.wastedTimeMs,
      error: testRunsCases.error,
      failureClusterId: testRunsCases.failureClusterId,
      title: testCases.title,
      externalId: testCases.externalId,
      displayTitle: testCases.displayTitle,
      filePath: testCases.filePath,
      tags: testCases.tags,
      owner: testCases.owner,
      locks: testRunsCases.locks,
      shardIndex: testRunsCases.shardIndex,
      startedAt: testRunsCases.startedAt,
      line: testRunsCases.line,
    })
    .from(testRunsCases)
    .innerJoin(testCases, eq(testRunsCases.testCaseId, testCases.id))
    .where(eq(testRunsCases.testRunId, runId));

  // Each project's and repetition's last attempt says whether a test's bug still shows there.
  const looksFixedRows = looksFixedTests(caseRows);
  const namedBugs = looksFixedRows.flatMap((row) => {
    const bug = Number((row.testMeta as TestMetadata | null)?.bug);
    return bug ? [bug] : [];
  });
  const knownBugReports = new Set(
    namedBugs.length
      ? (
          await db
            .select({ id: bugReports.id })
            .from(bugReports)
            .where(and(eq(bugReports.projectId, run.projectId), inArray(bugReports.id, namedBugs)))
        ).map((r) => r.id)
      : [],
  );
  // One row per failing test, the attempt that decides its outcome: never its retries, never a flaky test's failed attempt.
  const failingRows = testOutcomes(caseRows).filter(
    (row) => FAIL_STATUSES.includes(row.status) && !isExpectedFailurePassed(row.status, row.expectedStatus),
  );
  const flakyRows = [...flakyFinalAttempts(caseRows)];
  const quarantinedIds = await getQuarantinedCaseIds(db, run.projectId).catch(() => new Set<number>());
  // In the unit of the run's `failedTests`, which it is subtracted from: one final attempt per test, project and
  // repetition, so a quarantined test's retries never cancel another test's failure.
  const quarantinedFailures = finalAttempts(caseRows).filter(
    (row) =>
      FAIL_STATUSES.includes(row.status) &&
      !isExpectedFailurePassed(row.status, row.expectedStatus) &&
      quarantinedIds.has(row.testCaseId),
  ).length;

  // `computeRunInsights` owns the baseline comparison; reuse it rather than
  // re-deriving "new versus pre-existing" with a second, divergent rule.
  const insights = await computeRunInsights(db, runId).catch(() => null);
  const newRegressionIds = new Set<number>((insights?.newRegressions ?? []).map((entry) => entry.executionId));

  // Flake exoneration: on a feature branch, mark a failure that is already flaky
  // on the default branch, in the project's default environment when it has one,
  // so the reviewer knows it is likely not this change's doing. Skipped for runs
  // already on the default branch (nothing to compare).
  const runBranch = run.branch ?? resolveRunBranch(run.metadata);
  const defaultBranch = await resolveDefaultBranch(db, project, run.metadata);
  const defaultBranchFlaky = new Map<number, { branch: string; flakinessScore: number }>();
  if (runBranch && runBranch !== defaultBranch) {
    const flaky = await getProjectFlakyTests(
      db,
      run.projectId,
      DEFAULT_BRANCH_FLAKY_RUNS,
      undefined,
      undefined,
      defaultBranch,
    ).catch(() => []);
    for (const test of flaky) {
      defaultBranchFlaky.set(test.testCaseId, { branch: defaultBranch, flakinessScore: test.score });
    }
  }

  const { newRegressions, preExisting } = await buildFailureEntries(
    db,
    run.projectId,
    failingRows,
    newRegressionIds,
    defaultBranchFlaky,
  );

  const newClusters = await db
    .select({ id: failureClusters.id, signature: failureClusters.signature })
    .from(failureClusters)
    .where(and(eq(failureClusters.firstSeenRunId, runId), eq(failureClusters.projectId, run.projectId)));

  const clusterCaseCounts = new Map<number, number>();
  for (const row of failingRows) {
    if (row.failureClusterId == null) continue;
    clusterCaseCounts.set(row.failureClusterId, (clusterCaseCounts.get(row.failureClusterId) ?? 0) + 1);
  }

  // Wasted CI time, same definition the analytics widget uses: time inside wait
  // steps, plus the whole duration of any attempt that ended failed.
  const wastedTotalMs = caseRows.reduce((total, row) => {
    const waits = row.wastedTimeMs ?? 0;
    const failedAttempt = FAIL_STATUSES.includes(row.status) ? (row.duration ?? 0) : 0;
    return total + waits + failedAttempt;
  }, 0);

  const meta = (run.metadata as RunMetadata | null) ?? null;
  const attempt = Number(meta?.ci?.runAttempt);
  const annotated = (row: CaseRow, flaky: boolean) => ({
    title: testTextLabel(row),
    filePath: row.filePath,
    line: row.line,
    message: errorExcerpt(row.error, ANNOTATION_ERROR_MAX) ?? null,
    flaky,
  });

  return {
    runId,
    runUrl: `${siteUrl}/test-runs/${runId}`,
    projectName: project.label || project.name,
    status: run.status,
    totalTests: run.totalTests,
    passedTests: run.passedTests,
    failedTests: run.failedTests,
    flakyTests: run.flakyTests,
    skippedTests: run.skippedTests,
    didNotRunTests: run.didNotRunTests,
    suite: runSuite(run.metadata),
    commit: runHeadCommit(run.metadata),
    ciBuildUrl: meta?.ci?.buildUrl?.trim() || null,
    ciAttempt: Number.isInteger(attempt) && attempt > 0 ? attempt : null,
    environment: run.environment ?? null,
    runTags: runTagsOf(run.metadata),
    declaredReason: meta?.declared?.reason?.trim() || null,
    reusedTests: Math.max(0, run.reusedCount),
    durationMs: run.duration ?? null,
    newRegressions,
    preExisting,
    looksFixed: looksFixedRows.map((row) => {
      const bug = Number((row.testMeta as TestMetadata | null)?.bug) || null;
      return {
        title: testTextLabel(row),
        filePath: row.filePath,
        executionId: row.id,
        bugId: bug,
        bugReportExists: bug != null && knownBugReports.has(bug),
      };
    }),
    flaky: flakyRows.map((row) => ({
      title: testTextLabel(row),
      filePath: row.filePath,
      line: row.line,
      errorExcerpt: null,
      executionId: row.id,
      tags: Array.isArray(row.tags) ? (row.tags as string[]) : null,
      owner: row.owner,
    })),
    annotatedTests: annotatedTestsOf(failingRows, flakyRows).map(({ row, flaky }) => annotated(row, flaky)),
    newClusters: newClusters.map((cluster) => ({
      id: cluster.id,
      signature: cluster.signature,
      caseCount: clusterCaseCounts.get(cluster.id) ?? 0,
    })),
    fixedClusters: fixedClusters.map((fix) => ({
      id: fix.clusterId,
      label: fix.title || fix.signature,
      testCount: fix.testCount,
      verification: fix.verification,
      timeToResolutionMs: fix.timeToResolutionMs,
      ...(fix.healPr ? { healPr: { number: fix.healPr.number, url: fix.healPr.url } } : {}),
    })),
    wastedMinutes: wastedTotalMs > 0 ? wastedTotalMs / 60000 : null,
    selection: (() => {
      const stamp = (run.filterDetails as FilterDetails | null)?.selection;
      return stamp ? { key: stamp.key, testCount: stamp.resolvedCount } : null;
    })(),
    splitLocks: (() => {
      const held = locksHeldAcrossShards(
        caseRows.map((row) => ({
          id: row.id,
          shardIndex: row.shardIndex,
          startedAt: row.startedAt,
          duration: row.duration,
          locks: Array.isArray(row.locks) ? (row.locks as string[]) : [],
        })),
      );
      return held.length ? held : null;
    })(),
    hasBaseline: insights?.hasBaseline ?? false,
    quarantinedFailures,
    quarantineFailsStatus: project.quarantineFailsStatus === true,
  };
}

/** The tags a run was reported with (the reporter's `tags` option), or null for none. */
function runTagsOf(metadata: unknown): string[] | null {
  const raw = (metadata as { tags?: unknown } | null)?.tags;
  const tags = Array.isArray(raw) ? raw.filter((t): t is string => typeof t === 'string' && t.trim() !== '') : [];
  return tags.length ? tags.slice(0, 20) : null;
}

/**
 * Whether the pull request number a run's CI named belongs to `repositoryUrl`:
 * the CI's own repository (`owner/repo`, recorded on GitHub Actions and
 * Bitbucket Pipelines) is that one, or was not recorded. A suite checked out
 * from another repository names its CI's pull requests, not this one's.
 */
export function ciNamesRepository(ciRepository: string | null | undefined, repositoryUrl: string): boolean {
  const named = ciRepository
    ?.trim()
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase();
  if (!named) return true;
  return repositoryUrl.toLowerCase().endsWith(`/${named}`);
}

/**
 * The open pull request a run belongs to: the one its CI named, a pull request
 * from a fork included, else the one open on its branch. Null when neither is.
 */
export async function findRunPullRequestNumber(
  provider: Pick<ScmProvider, 'fetchPullRequest' | 'findPullRequestForBranch'>,
  prNumber: number | null,
  branch: string | null,
): Promise<number | null> {
  if (prNumber != null) {
    const named = await provider.fetchPullRequest(prNumber).catch(() => null);
    if (named?.state === 'open' || named?.state === 'draft') return prNumber;
  }
  if (!branch) return null;
  return (await provider.findPullRequestForBranch(branch).catch(() => null))?.number ?? null;
}

/**
 * Resolve the pull request for a finished run and post the comment, the
 * commit status and the check run. Returns what it managed to do, for logs and
 * tests. The run's pending status and check run (`pending-status.ts`) stop
 * first, and land before the final ones; what no final post replaces is
 * closed, whether the feedback was posted or failed.
 */
export async function postRunPrFeedback(
  db: DbClient,
  runId: number,
  fixedClusters: VerifiedFix[] = [],
  changeCoverage: PrChangeCoverage | null = null,
  locatorBreaks: PrLocatorBreaks | null = null,
  /** The run posted before, and posts again: a run of its commit that ended later keeps the last word. */
  refresh = false,
): Promise<FeedbackResult> {
  const pending = await pendingStatuses.stop(runId);
  const final: FinalPosts = {};
  try {
    const change = { coverage: changeCoverage, locatorBreaks };
    return await postFinishedRunFeedback(db, runId, fixedClusters, change, pending, final, refresh);
  } finally {
    if (pending) {
      await closeUnreplaced(db, runId, pending, final).catch((e) =>
        console.error(`[pr-feedback] could not close the pending status of run #${runId}`, e),
      );
    }
  }
}

/** Close what the run's pending status and check run left in progress and no final post replaced. */
async function closeUnreplaced(db: DbClient, runId: number, pending: StatusTarget, final: FinalPosts): Promise<void> {
  const closeStatus = pending.context !== null && final.statusContext !== pending.context;
  const closeCheck = pending.checkRunId !== null && final.checkRunId !== pending.checkRunId;
  if (!closeStatus && !closeCheck) return;
  const closing: StatusTarget = {
    ...pending,
    context: closeStatus ? pending.context : null,
    checkRunId: closeCheck ? pending.checkRunId : null,
  };
  const status = await storedRunStatus(db, runId).catch(() => null);
  await postClosingStatus(closing, runId, status ?? 'ended');
}

/** The final commit status and check run a run's feedback posted, filled as the host accepts each. */
interface FinalPosts {
  statusContext?: string;
  /** The host's id of the check run it completed. */
  checkRunId?: string;
}

/** What a run's feedback did: its comment, its status and check run, and the names it posted them under. */
interface FeedbackResult extends FinalPosts {
  posted: boolean;
  comment: boolean;
  status: boolean;
  reason?: string;
}

/** One post at a time writes a project's comment on a pull request, so each finds what the one before it recorded. */
const pullRequestCommentLock = createKeyedLock<string>();

/**
 * Create or edit the run's summary comment on its pull request and record it, or null when none was posted: the
 * comment there is left to a later run (`hasNewerPostOnPullRequest`), the settings keep this run quiet, or the host refused it.
 */
async function postSummaryComment(
  db: DbClient,
  provider: Pick<ScmProvider, 'postPullRequestComment'>,
  run: PullRequestRun,
  settings: PrFeedbackSettings,
  summary: PrSummaryInput,
  /** The comment the run posted before, when its feedback is refreshed. */
  postedId: string | null,
): Promise<ScmPostedComment | null> {
  if (await hasNewerPostOnPullRequest(db, run).catch(() => false)) return null;
  // `failure` silences routine green runs, but a run that closed a cluster, opened a new leak or left its change
  // untested is news; `change` posts when the verdict differs from the last one on the pull request. A run that
  // already posted its comment (a refresh) updates it whatever the rule says.
  const previous = settings.commentWhen === 'change' ? await previousPostedOutcome(db, run).catch(() => null) : null;
  if (!postedId && isQuietRun(settings, summary, previous)) return null;
  const marker = prCommentMarker(run.projectId, run.suite);
  const comment = await provider.postPullRequestComment(run.prNumber, marker, buildPrComment(summary, marker), {
    // A run without a suite takes over a comment whose marker names no project.
    adopt: run.suite ? undefined : PR_COMMENT_MARKER,
    recorded: await recordedCommentIds(db, run).catch(() => []),
  });
  // Recorded before the statuses are sent: a run that ends meanwhile finds the comment by this record when the
  // token cannot name its account.
  if (comment?.id && comment.id !== postedId) {
    await recordPrFeedbackPost(db, { ...run, commentId: comment.id }).catch((e) =>
      console.error(`[pr-feedback] could not record the comment of run #${run.runId}`, e),
    );
  }
  return comment;
}

async function postFinishedRunFeedback(
  db: DbClient,
  runId: number,
  fixedClusters: VerifiedFix[],
  {
    coverage: changeCoverage,
    locatorBreaks,
  }: { coverage: PrChangeCoverage | null; locatorBreaks: PrLocatorBreaks | null },
  pending: StatusTarget | null,
  final: FinalPosts,
  refresh: boolean,
): Promise<FeedbackResult> {
  const none = (reason: string) => ({ posted: false, comment: false, status: false, reason });

  const settings = await getPrFeedbackSettings(db);
  if (!settings.enabled) return none('disabled');

  const siteUrl = publicSiteUrl();
  if (!siteUrl) return none('PIWI_SITE_URL is not set, so comment links would be unusable');

  const [run] = await db.select().from(testRuns).where(eq(testRuns.id, runId));
  if (!run) return none('run not found');

  const meta = (run.metadata as RunMetadata | null) ?? null;
  const branch = meta?.scm?.branch?.trim() || null;
  const commit = runHeadCommit(run.metadata);
  const suite = runSuite(run.metadata);
  const repositoryUrl = normalizeGitUrl(meta?.scm?.remoteUrl ?? null);
  if (!repositoryUrl) return none('run has no repository URL in its SCM metadata');
  if (!branch && !commit) return none('run has neither a branch nor a commit');

  const provider = await createFeedbackProvider(repositoryUrl, db, run.projectId);
  if (!provider) return none(`unsupported SCM host for ${repositoryUrl}`);

  const summary = await buildRunPrSummary(db, runId, siteUrl, fixedClusters);
  if (!summary) return none('could not build the run summary');

  // The Test Map's surfaces (the files no test reached in the "Uncovered
  // changes" section, and the locators the change breaks) are dropped when the
  // project declined `test-map`; the changed lines are coverage's and stay. The
  // graph and its `changes` edges are still written on ingest — a declined
  // capability that receives data reads active — this only withholds the PR
  // surfaces.
  const states = await resolveProjectStates(db, run.projectId);
  const testMapDeclined = states['test-map'] === 'declined';
  const effectiveChangeCoverage =
    changeCoverage && testMapDeclined ? { ...changeCoverage, fileReach: false } : changeCoverage;
  summary.changeCoverage = effectiveChangeCoverage;
  summary.locatorBreaks = testMapDeclined ? null : locatorBreaks;
  summary.newLeaks = states.resources === 'declined' ? null : await readNewLeaks(db, runId);

  const outcome = runOutcome(summary);
  const previousPost = await readPrFeedbackPost(db, runId).catch(() => null);

  let commentPosted = false;
  let prNumber = runPrNumber(run.metadata);
  const overtaken = async () =>
    refresh && (await hasLaterPostOnCommit(db, { projectId: run.projectId, runId, repositoryUrl, prNumber, suite }));
  let commentId: string | null = null;
  if (settings.comment) {
    const named = ciNamesRepository(meta?.ci?.repository, repositoryUrl) ? prNumber : null;
    const pullRequestNumber = await findRunPullRequestNumber(provider, named, branch);
    if (pullRequestNumber != null) {
      prNumber = pullRequestNumber;
      const comment = await pullRequestCommentLock(`${run.projectId}:${pullRequestNumber}`, async () =>
        (await overtaken())
          ? null
          : postSummaryComment(
              db,
              provider,
              { projectId: run.projectId, runId, repositoryUrl, prNumber: pullRequestNumber, suite },
              settings,
              summary,
              previousPost?.commentId ?? null,
            ),
      );
      commentPosted = comment !== null;
      commentId = comment?.id ?? null;
    }
  }

  if (await overtaken()) return none('a run of the commit that ended later has the last word');

  // A commit status is a state rather than a message, so it is set whatever the comment rule says.
  let statusPosted = false;
  const statuses: string[] = [];
  const nameScope = await feedbackNameScope(db, run.projectId, suite);
  const statusContext = withSuite(settings.statusContext, nameScope);
  if (settings.status && commit) {
    statusPosted = await provider.postCommitStatus(commit, {
      ...buildCommitStatus(summary, statusContext),
      ref: branch,
    });
    if (statusPosted) {
      final.statusContext = statusContext;
      statuses.push(statusContext);
    }
    // A second, informational status for change coverage — warn-only.
    if (effectiveChangeCoverage && hasChangeCoverage(effectiveChangeCoverage)) {
      const coverageContext = withSuite(`${settings.statusContext}/change-coverage`, nameScope);
      const coveragePosted = await provider
        .postCommitStatus(commit, {
          ...buildChangeCoverageStatus(
            effectiveChangeCoverage,
            changeCoverageStatusUrl(effectiveChangeCoverage, summary.runUrl),
            coverageContext,
          ),
          ref: branch,
        })
        .catch(() => false);
      if (coveragePosted) statuses.push(coverageContext);
    }
  }

  // The check run, through a GitHub App only: the verdict, the summary and an annotation on each failing test.
  let checkRunId: string | null = null;
  const checks = checkRunPublisher(provider);
  if (settings.checkRun && checks && commit) {
    const checkName = withSuite(settings.checkName, nameScope);
    // A check run completed before (a refresh) keeps the annotations it has: the host adds each batch to them.
    const annotations = previousPost?.checkRunId
      ? []
      : buildCheckAnnotations(summary.annotatedTests ?? [], meta?.scm?.rootPath, {
          max: settings.maxAnnotations,
          flaky: settings.flakyAnnotations,
        });
    checkRunId = await checks.publishCheckRun(
      commit,
      {
        name: checkName,
        status: 'completed',
        conclusion: checkRunConclusion(summary, settings.checkNeutral),
        externalId: String(runId),
        detailsUrl: summary.runUrl,
        output: buildCheckRunOutput(summary),
        annotations,
      },
      previousPost?.checkRunId ?? (pending?.checkName === checkName ? pending.checkRunId : null),
    );
    if (checkRunId) final.checkRunId = checkRunId;
  }

  if (commentPosted || statuses.length > 0 || checkRunId) {
    await recordPrFeedbackPost(db, {
      projectId: run.projectId,
      runId,
      repositoryUrl,
      prNumber,
      commentId,
      statuses,
      fixes: fixedClusters,
      suite,
      outcome,
      checkRunId,
    }).catch((e) => console.error(`[pr-feedback] could not record the feedback of run #${runId}`, e));
  }

  return {
    posted: commentPosted || statusPosted || checkRunId !== null,
    comment: commentPosted,
    status: statusPosted,
    ...final,
  };
}

/**
 * The leaks and Node handles of a run that its base branch never showed, and
 * the open ones of the base branch it closed, or null when the run sent no
 * resource report.
 */
async function readNewLeaks(db: DbClient, runId: number): Promise<PrSummaryInput['newLeaks']> {
  const novelty = await runFindingsNovelty(db, runId).catch(() => null);
  if (!novelty) return null;
  return {
    baseBranch: novelty.baseBranch,
    leaks: novelty.findings
      .filter((f) => f.isNew && (isLeak(f.finding) || f.finding.verdict === 'handle'))
      .map((f) => f.finding),
    closed: await runClosedFindings(db, runId, novelty).catch(() => []),
  };
}

/** A finished run's analysis, as the pull-request feedback reads it: each part settles on its own and never rejects. */
export interface FinishedRunAnalysis {
  /** The clusters the run verified as fixed; empty when the verification failed. */
  fixed: Promise<VerifiedFix[]>;
  /** The run's change coverage once stored; null when there is none, or it failed. */
  coverage: Promise<RunChangeCoverage | null>;
}

/**
 * Start a finished run's analysis in the background, whether or not its
 * verdict is posted: the project's scenario gaps, the run's change coverage
 * and the verification of the clusters it fixed, each under its own use. Each
 * step logs its own failure. Fix verification starts once `linked` settles, so
 * it, and every step that waits on `fixed` (automatic creation, the
 * pull-request comment), count a cluster just linked to the issue its tests
 * name as tracked.
 */
export function analyzeFinishedRunInBackground(
  db: DbClient,
  runId: number,
  /** Settles once the run's clusters are linked to the issues their tests name; fix verification waits for it. */
  linked: Promise<unknown> = Promise.resolve(),
): FinishedRunAnalysis {
  // Recompute the project-wide scenario gaps off the request path, so success-
  // only, single-covering-test and surface-drift gaps and their self-closing
  // stay live on every finished run — not only from the manual recompute.
  computeScenarioGapsForRun(db, runId).catch((e) => console.error('[scenario-gaps] computeScenarioGaps failed', e));

  // Change coverage runs regardless of the comment opt-in: it writes the graph's
  // `changes` edges and the changed-unreached gaps every instance with history
  // and an SCM token gets for free. Its result also feeds the comment section.
  const coverage = computeRunChangeCoverage(db, runId).catch((e) => {
    console.error('[change-coverage] computeRunChangeCoverage failed', e);
    return null;
  });
  const fixed = linked
    .catch(() => undefined)
    .then(() => verifyClusterFixes(db, runId))
    .catch((e) => {
      console.error('[fix-verification] verifyClusterFixes failed', e);
      return [] as VerifiedFix[];
    });
  return { fixed, coverage };
}

/**
 * Fire-and-forget posting for the run-finalize paths, from the run's
 * analysis. Returns once change coverage is stored, with the run's locator
 * breaks that locator healing reads; the comment is posted after that, in the
 * background.
 *
 * Fix verification runs first and its result is handed to the comment, so the
 * two stay in one order rather than racing: a comment that omitted the cluster
 * this run just closed would be reporting the wrong news.
 */
export function postRunPrFeedbackInBackground(
  db: DbClient,
  runId: number,
  analysis: FinishedRunAnalysis,
): Promise<void> {
  const inFlight = { stale: false };
  feedbackInFlight.set(runId, inFlight);
  Promise.all([analysis.fixed, analysis.coverage])
    .then(([fixed, change]) => postRunPrFeedback(db, runId, fixed, change?.pr ?? null, change?.locatorBreaks ?? null))
    .then((result) => {
      if (!result.posted && result.reason && result.reason !== 'disabled') {
        console.warn(`[pr-feedback] nothing posted for run #${runId}: ${result.reason}`);
      }
    })
    .catch((e) => console.error('[pr-feedback] postRunPrFeedback failed', e))
    .finally(() => {
      feedbackInFlight.delete(runId);
      if (inFlight.stale) void refreshRunPrFeedback(db, runId);
    });
  return analysis.coverage.then(() => undefined);
}

/** Runs whose feedback is being posted, and whether their commit's coverage changed meanwhile. */
const feedbackInFlight = new Map<number, { stale: boolean }>();

/** Runs of a commit a coverage change refreshes the feedback of, the newest first. */
const REFRESHED_RUNS_SCANNED = 20;

/**
 * Post a run's feedback again with its change coverage recomputed, keeping the
 * fixes its comment reported: a coverage upload or a run coverage of its
 * commit changes the patch coverage and the files a suite ran. Only the run
 * that has the last word on its pull request and its commit is refreshed, so
 * neither an older commit nor a run that ended before another overwrites what
 * a later one posted. A failure is logged.
 */
export async function refreshRunPrFeedback(db: DbClient, runId: number): Promise<void> {
  try {
    const post = await readPrFeedbackPost(db, runId);
    if (!post) return;
    if ((await hasNewerPostOnPullRequest(db, post)) || (await hasLaterPostOnCommit(db, post))) return;
    const change = await computeRunChangeCoverage(db, runId);
    await postRunPrFeedback(db, runId, post.fixes, change?.pr ?? null, change?.locatorBreaks ?? null, true);
  } catch (e) {
    console.error(`[pr-feedback] could not refresh the feedback of run #${runId}`, e);
  }
}

/**
 * Refresh the feedback of the run of each suite that posted last on a commit, once its
 * coverage changed. A run whose feedback is still being posted is refreshed
 * when it is.
 */
export async function refreshCommitPrFeedback(db: DbClient, projectId: number, commit: string): Promise<void> {
  const runs = await db
    .select({ id: testRuns.id })
    .from(testRuns)
    .where(and(eq(testRuns.projectId, projectId), eq(testRuns.commit, commit), notPrivateRun()))
    .orderBy(desc(testRuns.startTime), desc(testRuns.id))
    .limit(REFRESHED_RUNS_SCANNED);
  if (runs.length === 0) return;
  let pending = false;
  for (const run of runs) {
    const inFlight = feedbackInFlight.get(run.id);
    if (inFlight) {
      inFlight.stale = true;
      pending = true;
    }
  }
  if (pending) return;
  const posts = await db
    .select({ runId: prFeedbackPosts.runId, suite: prFeedbackPosts.suite })
    .from(prFeedbackPosts)
    .where(
      and(
        eq(prFeedbackPosts.projectId, projectId),
        inArray(
          prFeedbackPosts.runId,
          runs.map((r) => r.id),
        ),
      ),
    )
    .orderBy(desc(prFeedbackPosts.id));
  const refreshed = new Set<string>();
  for (const { runId, suite } of posts) {
    if (refreshed.has(suite ?? '')) continue;
    refreshed.add(suite ?? '');
    await refreshRunPrFeedback(db, runId);
  }
}

/**
 * Recompute a finished run's project-wide scenario gaps, scoped to the run's
 * branch. The branch tag is resolved from stored project fields only, so this
 * makes no SCM call; the nightly sweep re-resolves an unknown default branch.
 */
async function computeScenarioGapsForRun(db: DbClient, runId: number): Promise<void> {
  const [run] = await db
    .select({ projectId: testRuns.projectId, branch: testRuns.branch, metadata: testRuns.metadata })
    .from(testRuns)
    .where(eq(testRuns.id, runId));
  if (!run) return;
  const [project] = await db
    .select({ id: projects.id, defaultBranch: projects.defaultBranch })
    .from(projects)
    .where(eq(projects.id, run.projectId));
  const branch = project ? await resolveRunBranchTagFromStored(db, project, run.metadata, run.branch) : null;
  // Serialize per project so a run finishing while a manual recompute (or another
  // run) is mid-flight does not race its graph and gap writes.
  await withProjectGraphLock(run.projectId, () => computeScenarioGaps(db, run.projectId, { branch }));
}

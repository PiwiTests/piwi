/**
 * Suspect lines in the demo, through the same shared reads and join the
 * server uses: the failing executions' coverage, joined with the changes of
 * the demo's canned history over the range the server reads
 * (`suspectRangeOf`: from the last green run's commit to the run's, or between
 * their deployed commits), and scored against the run's passing executions.
 * Only the source of the changes and of the default branch differ: the demo
 * reads its canned history and the project's stored default branch.
 */
import {
  clusterSuspectTarget,
  executionSuspectTarget,
  joinSuspectChanges,
  type SuspectRun,
} from '#shared/handlers/suspect-lines';
import {
  unavailableSuspectLines,
  type ClusterSuspectLinesAnswer,
  type SuspectLinesAnswer,
} from '#shared/suspect-lines';
import { eq } from 'drizzle-orm';
import type { DrizzleDB } from '#shared/handlers/db';
import { deployedChanges } from '#shared/handlers/deployed-changes';
import { resolveFallbackBranch } from '#shared/handlers/baseline-scope';
import { buildCommitRange } from '#shared/utils/run-metadata';
import { projects } from '~~/server/database/schema';
import { selectBaselineRun } from '~~/server/utils/branch-baseline';
import { resolveRunBranch } from '~~/server/utils/run-branch';
import type { RunMetadata } from '~~/server/utils/run-json-types';
import { FALLBACK_DEFAULT_BRANCH, normalizeGitUrl } from '~~/server/utils/scm/git-url';
import { suspectRangeOf, type SuspectRange } from '~~/server/utils/suspect-range';
import { getDemoChangesBetween } from '../demo-scm';

/**
 * The range of a run's suspect lines by the server's rule, from the demo's baseline: the last green run the baseline
 * ladder picks, on the run's branch or the one it forked from, with the project's stored default branch.
 */
async function demoRange(db: DrizzleDB, run: SuspectRun): Promise<SuspectRange> {
  const metadata = run.metadata as RunMetadata | null;
  const branch = run.branch ?? resolveRunBranch(metadata);
  const [project] = await db
    .select({ defaultBranch: projects.defaultBranch })
    .from(projects)
    .where(eq(projects.id, run.projectId));
  const fallback = resolveFallbackBranch(metadata, project?.defaultBranch ?? FALLBACK_DEFAULT_BRANCH);
  const selection = await selectBaselineRun(db, {
    projectId: run.projectId,
    before: run.startTime,
    branch,
    environment: run.environment,
    fallbackBranch: fallback.branch,
  });
  if (!selection) return suspectRangeOf({ hasGreen: false });
  const lastGreen = selection.run;
  const greenMetadata = lastGreen.metadata as RunMetadata | null;
  const lastGreenCommit = greenMetadata?.scm?.commit ?? null;
  const currentCommit = metadata?.scm?.commit ?? null;
  const repositoryUrl = normalizeGitUrl(metadata?.scm?.remoteUrl ?? greenMetadata?.scm?.remoteUrl ?? null);
  const deployed =
    run.environmentId != null
      ? await deployedChanges(
          db,
          {
            id: run.id,
            projectId: run.projectId,
            environmentId: run.environmentId,
            startTime: run.startTime,
            metadata: run.metadata,
          },
          lastGreen,
        )
      : null;
  return suspectRangeOf({
    hasGreen: true,
    lastGreenRunId: lastGreen.id,
    lastGreenCommit,
    currentCommit,
    commitRange: buildCommitRange(repositoryUrl, lastGreenCommit, currentCommit),
    deployed,
  });
}

/** The suspect lines of failing executions of one run, over the range the server reads, in the demo's history. */
async function joinDemoChanges(db: DrizzleDB, run: SuspectRun, failingIds: number[]): Promise<SuspectLinesAnswer> {
  const range = await demoRange(db, run);
  if ('reason' in range) return unavailableSuspectLines(range.reason, range.known);
  const known = {
    range: { from: range.from, to: range.to },
    baselineRunId: range.baselineRunId,
    ...(range.deployed ? { deployed: range.deployed } : {}),
  };
  const changes = getDemoChangesBetween(run.projectId, range.from, range.to);
  if (!changes) return unavailableSuspectLines('no-scm', known);
  return joinSuspectChanges(db, run, failingIds, changes, known);
}

/** An execution's suspect lines; null when there is no such execution. */
export async function demoExecutionSuspectLines(
  db: DrizzleDB,
  executionId: number,
): Promise<SuspectLinesAnswer | null> {
  const target = await executionSuspectTarget(db, executionId);
  if (!target) return null;
  if (target.reason) return unavailableSuspectLines(target.reason);
  return joinDemoChanges(db, target.run, target.failingIds);
}

/** A failure cluster's suspect lines. */
export async function demoClusterSuspectLines(db: DrizzleDB, clusterId: number): Promise<ClusterSuspectLinesAnswer> {
  const target = await clusterSuspectTarget(db, clusterId);
  if (target.reason) return { ...unavailableSuspectLines(target.reason), runId: target.runId };
  return { ...(await joinDemoChanges(db, target.run, target.failingIds)), runId: target.run.id };
}

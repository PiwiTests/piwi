/**
 * The pull-request feedback record: one row per run that reached its pull
 * request or commit, naming the host, the pull request, Piwi's comment, its
 * check run, the verdict posted and every commit status context the host
 * accepted. Written by
 * `postRunPrFeedback` and by the gate's commit status; Setup reads it to mark
 * pull-request feedback active.
 */
import { and, desc, eq, gt, gte, isNotNull, lt, or, sql, type AnyColumn } from 'drizzle-orm';
import { prFeedbackPosts, testRuns } from '../../database/schema';
import { detectScmHost } from '#shared/scm-urls';
import type { DbClient } from '../../database';
import type { VerifiedFix } from '../fix-verification';
import { sameRepository } from './git-url';
import { runHeadCommit, type PrOutcome } from '#shared/pr-feedback';

export interface PrFeedbackPostInput {
  projectId: number;
  runId: number;
  repositoryUrl: string;
  prNumber?: number | null;
  commentId?: string | null;
  /** Commit status contexts the host accepted. */
  statuses?: string[];
  /** The clusters the comment reported fixed; kept when this post names none. */
  fixes?: VerifiedFix[];
  /** The run's suite (`runSuite`), null for none. */
  suite?: string | null;
  /** The verdict posted; kept when this post names none. */
  outcome?: PrOutcome | null;
  /** The host's id of the run's completed check run; kept when this post names none. */
  checkRunId?: string | null;
}

export interface PrFeedbackPost {
  projectId: number;
  runId: number;
  provider: string;
  repositoryUrl: string;
  prNumber: number | null;
  commentId: string | null;
  statuses: string[];
  /** The clusters the run verified as fixed, as its comment reported them. */
  fixes: VerifiedFix[];
  suite: string | null;
  outcome: PrOutcome | null;
  /** The host's id of the run's completed check run, null when none was. */
  checkRunId: string | null;
}

/** A run's pull-request number from its SCM metadata, when the CI provider exposed one. */
export function runPrNumber(metadata: unknown): number | null {
  const raw = (metadata as { scm?: { prNumber?: unknown } | null } | null)?.scm?.prNumber;
  const n = raw == null || raw === '' ? NaN : Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** The feedback record of a run, or null when nothing was posted for it. */
export async function readPrFeedbackPost(db: DbClient, runId: number): Promise<PrFeedbackPost | null> {
  const [row] = await db.select().from(prFeedbackPosts).where(eq(prFeedbackPosts.runId, runId));
  if (!row) return null;
  return {
    projectId: row.projectId,
    runId: row.runId,
    provider: row.provider,
    repositoryUrl: row.repositoryUrl,
    prNumber: row.prNumber ?? null,
    commentId: row.commentId ?? null,
    statuses: Array.isArray(row.statuses) ? (row.statuses as string[]) : [],
    fixes: Array.isArray(row.fixes) ? (row.fixes as VerifiedFix[]) : [],
    suite: row.suite ?? null,
    outcome: row.outcome === 'success' || row.outcome === 'failure' ? row.outcome : null,
    checkRunId: row.checkRunId ?? null,
  };
}

/** The host's ids of the comments recorded on a pull request by any run of the instance, whichever its project. */
export async function recordedCommentIds(
  db: DbClient,
  input: { repositoryUrl: string; prNumber: number },
): Promise<string[]> {
  const rows = await db
    .selectDistinct({ repositoryUrl: prFeedbackPosts.repositoryUrl, commentId: prFeedbackPosts.commentId })
    .from(prFeedbackPosts)
    .where(and(eq(prFeedbackPosts.prNumber, input.prNumber), isNotNull(prFeedbackPosts.commentId)));
  return rows.filter((row) => sameRepository(row.repositoryUrl, input.repositoryUrl)).map((row) => row.commentId!);
}

/** A run on a pull request, as its project and suite know it. */
export interface PullRequestRun {
  projectId: number;
  runId: number;
  repositoryUrl: string;
  prNumber: number;
  suite: string | null;
}

/**
 * The conditions a joined run meets when it started before or after `runId`, by start time then id: a run sent whole
 * once it ended gets its id then, after those of runs that started later. Null once the run is gone.
 */
async function startedAround(db: DbClient, runId: number) {
  const [run] = await db
    .select({ startTime: testRuns.startTime, metadata: testRuns.metadata })
    .from(testRuns)
    .where(eq(testRuns.id, runId));
  if (!run) return null;
  const sameStart = eq(testRuns.startTime, run.startTime);
  return {
    startTime: run.startTime,
    commit: runHeadCommit(run.metadata),
    before: or(lt(testRuns.startTime, run.startTime), and(sameStart, lt(testRuns.id, runId))),
    after: or(gt(testRuns.startTime, run.startTime), and(sameStart, gt(testRuns.id, runId))),
  };
}

/**
 * The verdict the last earlier run of the project and suite posted on the pull
 * request, or null when none posted one: what `commentWhen: 'change'` compares
 * a run's verdict to.
 */
export async function previousPostedOutcome(db: DbClient, input: PullRequestRun): Promise<PrOutcome | null> {
  const started = await startedAround(db, input.runId);
  if (!started) return null;
  const rows = await db
    .select({
      repositoryUrl: prFeedbackPosts.repositoryUrl,
      suite: prFeedbackPosts.suite,
      outcome: prFeedbackPosts.outcome,
    })
    .from(prFeedbackPosts)
    .innerJoin(testRuns, eq(testRuns.id, prFeedbackPosts.runId))
    .where(
      and(eq(prFeedbackPosts.projectId, input.projectId), eq(prFeedbackPosts.prNumber, input.prNumber), started.before),
    )
    .orderBy(desc(testRuns.startTime), desc(testRuns.id))
    .limit(PREVIOUS_POSTS_SCANNED);
  const previous = rows.find(
    (row) =>
      (row.suite ?? null) === input.suite &&
      (row.outcome === 'success' || row.outcome === 'failure') &&
      sameRepository(row.repositoryUrl, input.repositoryUrl),
  );
  return (previous?.outcome as PrOutcome | undefined) ?? null;
}

/** Earlier posts of a pull request read to find its suite's last verdict. */
const PREVIOUS_POSTS_SCANNED = 50;

/**
 * Whether the comment on `post`'s pull request is left to a run of its project
 * and suite that started later on another commit, once that run's comment or
 * verdict is posted: a gate's status alone says nothing of the comment. Runs of
 * one commit share its status, which the last one to end sets, so the comment
 * is that one's too. A run that posted before this one started is not later,
 * whatever its machine's clock says. The repositories are compared whatever
 * form each post stored (https or SSH, a host alias, case).
 */
export async function hasNewerPostOnPullRequest(
  db: DbClient,
  post: Omit<PullRequestRun, 'prNumber'> & { prNumber: number | null },
): Promise<boolean> {
  if (post.prNumber == null) return false;
  const started = await startedAround(db, post.runId);
  if (!started) return false;
  const later = await db
    .select({
      repositoryUrl: prFeedbackPosts.repositoryUrl,
      suite: prFeedbackPosts.suite,
      metadata: testRuns.metadata,
    })
    .from(prFeedbackPosts)
    .innerJoin(testRuns, eq(testRuns.id, prFeedbackPosts.runId))
    .where(
      and(
        eq(prFeedbackPosts.projectId, post.projectId),
        eq(prFeedbackPosts.prNumber, post.prNumber),
        or(isNotNull(prFeedbackPosts.commentId), isNotNull(prFeedbackPosts.outcome)),
        gte(prFeedbackPosts.createdAt, started.startTime),
        started.after,
      ),
    );
  return later.some(
    (row) =>
      (row.suite ?? null) === post.suite &&
      (started.commit === null || runHeadCommit(row.metadata) !== started.commit) &&
      sameRepository(row.repositoryUrl, post.repositoryUrl),
  );
}

/**
 * Whether another run of the commit, project and suite of `post` first posted its verdict after this run did: it ended
 * later, so the commit's status and the comment are its to set. False for a run that has posted nothing.
 */
export async function hasLaterPostOnCommit(
  db: DbClient,
  post: Omit<PullRequestRun, 'prNumber'> & { prNumber: number | null },
): Promise<boolean> {
  const run = { commit: testRuns.commit, metadata: testRuns.metadata };
  const [own] = await db
    .select({ id: prFeedbackPosts.id, ...run })
    .from(prFeedbackPosts)
    .innerJoin(testRuns, eq(testRuns.id, prFeedbackPosts.runId))
    .where(eq(prFeedbackPosts.runId, post.runId));
  if (!own?.commit) return false;
  const head = runHeadCommit(own.metadata) ?? own.commit;
  const later = await db
    .select({ repositoryUrl: prFeedbackPosts.repositoryUrl, suite: prFeedbackPosts.suite, ...run })
    .from(prFeedbackPosts)
    .innerJoin(testRuns, eq(testRuns.id, prFeedbackPosts.runId))
    .where(
      and(
        eq(prFeedbackPosts.projectId, post.projectId),
        post.prNumber == null ? eq(testRuns.commit, own.commit) : eq(prFeedbackPosts.prNumber, post.prNumber),
        or(isNotNull(prFeedbackPosts.commentId), isNotNull(prFeedbackPosts.outcome)),
        gt(prFeedbackPosts.id, own.id),
      ),
    );
  return later.some(
    (row) =>
      (row.suite ?? null) === post.suite &&
      (runHeadCommit(row.metadata) ?? row.commit) === head &&
      sameRepository(row.repositoryUrl, post.repositoryUrl),
  );
}

/**
 * Record what was posted for a run, merged into its existing record: the
 * status contexts add up, and a pull request or comment id already known is
 * kept when this post names none.
 */
export async function recordPrFeedbackPost(db: DbClient, input: PrFeedbackPostInput): Promise<void> {
  const existing = await readPrFeedbackPost(db, input.runId);
  const statuses = [...new Set([...(existing?.statuses ?? []), ...(input.statuses ?? [])])];
  const prNumber = input.prNumber ?? existing?.prNumber ?? null;
  const commentId = input.commentId ?? existing?.commentId ?? null;
  const fixes = input.fixes ?? existing?.fixes ?? null;
  const suite = input.suite !== undefined ? input.suite : (existing?.suite ?? null);
  const outcome = input.outcome ?? existing?.outcome ?? null;
  const checkRunId = input.checkRunId ?? existing?.checkRunId ?? null;
  const now = new Date();
  if (existing) {
    await db
      .update(prFeedbackPosts)
      .set({ prNumber, commentId, statuses, fixes, suite, outcome, checkRunId, updatedAt: now })
      .where(eq(prFeedbackPosts.runId, input.runId));
    return;
  }
  await db
    .insert(prFeedbackPosts)
    .values({
      projectId: input.projectId,
      runId: input.runId,
      provider: detectScmHost(input.repositoryUrl) ?? 'other',
      repositoryUrl: input.repositoryUrl,
      prNumber,
      commentId,
      statuses,
      fixes,
      suite,
      outcome,
      checkRunId,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: prFeedbackPosts.runId,
      // A record written since this one was read keeps what it holds wherever this post names nothing.
      set: {
        prNumber: heldUnlessNamed(prFeedbackPosts.prNumber),
        commentId: heldUnlessNamed(prFeedbackPosts.commentId),
        statuses,
        fixes: heldUnlessNamed(prFeedbackPosts.fixes),
        suite: heldUnlessNamed(prFeedbackPosts.suite),
        outcome: heldUnlessNamed(prFeedbackPosts.outcome),
        checkRunId: heldUnlessNamed(prFeedbackPosts.checkRunId),
        updatedAt: now,
      },
    });
}

/** In an upsert's update: the value the insert names, else the one the row holds. */
function heldUnlessNamed(column: AnyColumn) {
  return sql`coalesce(excluded.${sql.identifier(column.name)}, ${column})`;
}

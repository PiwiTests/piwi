/**
 * The pure verdicts of fix verification (`server/utils/fix-verification.ts`): what a quiet run and a failing run say
 * about a cluster's fix. No imports, so the demo seed generator replays the same rule under plain Node.
 */

/** What a run in which every affected test passed says about a cluster. */
export type QuietRunVerdict = 'fix' | 'same-commit' | 'other-branch';

/**
 * Whether a run that passed every test of a cluster records a fix. Unknown
 * commits are not compared; an unknown branch matches only another unknown
 * branch.
 */
export function classifyQuietRun(input: {
  runBranch: string | null;
  runCommit: string | null;
  failedBranch: string | null;
  failedCommit: string | null;
  defaultBranch: string | null;
}): QuietRunVerdict {
  const runCommit = input.runCommit?.trim() || null;
  const failedCommit = input.failedCommit?.trim() || null;
  if (runCommit && failedCommit && runCommit === failedCommit) return 'same-commit';
  const runBranch = input.runBranch?.trim() || null;
  const failedBranch = input.failedBranch?.trim() || null;
  if (runBranch === failedBranch) return 'fix';
  if (runBranch != null && runBranch === input.defaultBranch) return 'fix';
  return 'other-branch';
}

/**
 * How many runs in a row must pass every test of a flaky cluster before its
 * failure counts as stopped when nothing names a fix: a flaky test passes one
 * run by accident.
 */
export const FLAKY_FIX_RUNS = 5;

/** What a run that failed a cluster again says about the cluster's fix. */
export type FailingRunVerdict = 'regression' | 'other-branch';

/**
 * Whether a run that failed a cluster again says its fix did not hold: it ran
 * on the branch the fix landed on, or on the default branch. A failure on
 * another branch may come from code that never had the fix. An unknown branch
 * matches only another unknown branch.
 */
export function classifyFailingRun(input: {
  runBranch: string | null;
  fixBranch: string | null;
  defaultBranch: string | null;
}): FailingRunVerdict {
  const runBranch = input.runBranch?.trim() || null;
  const fixBranch = input.fixBranch?.trim() || null;
  if (runBranch === fixBranch) return 'regression';
  if (runBranch != null && runBranch === input.defaultBranch) return 'regression';
  return 'other-branch';
}

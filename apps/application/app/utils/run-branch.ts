/** Where a run's branch is read from: the stored `branch` column and the reporter's SCM metadata. */
interface RunBranchSource {
  branch?: string | null;
  metadata?: { scm?: { branch?: unknown } | null } | null;
}

/**
 * The branch a run tested: its stored `branch`, else the SCM metadata of a run stored before that column existed,
 * never the `HEAD` git reports on a detached checkout. Null when no branch is known.
 */
export function runBranch(run: RunBranchSource | null | undefined): string | null {
  if (run?.branch) return run.branch;
  const branch = run?.metadata?.scm?.branch;
  if (typeof branch !== 'string') return null;
  const trimmed = branch.trim();
  return trimmed && trimmed !== 'HEAD' ? trimmed : null;
}

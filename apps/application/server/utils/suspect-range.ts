/**
 * The range a run's suspect lines read, from its regression context: from the last green run's commit to the run's,
 * or for a run of a deployed environment between their deployed commits. Pure, so the demo reads its range by the
 * same rule.
 */
import type { SuspectLinesKnown, SuspectLinesReason } from '#shared/suspect-lines';
import type { RegressionContextResult } from './regression-context';

/** The range of a run's suspect lines, or why there is none. */
export type SuspectRange =
  | {
      from: string;
      to: string;
      repositoryUrl: string | null;
      baselineRunId: number;
      deployed?: SuspectLinesKnown['deployed'];
    }
  | { reason: SuspectLinesReason; known: SuspectLinesKnown };

/**
 * The range from the last green run's commit to the run's, as the regression context gives it. A run of a deployed
 * environment reads its application's range, between the deployed commits; with its own deployed commit unknown, it
 * reads the tests' range and says so (`deployed.commit` null).
 */
export function suspectRangeOf(
  regression:
    | (Pick<
        Extract<RegressionContextResult, { hasGreen: true }>,
        'lastGreenRunId' | 'lastGreenCommit' | 'currentCommit' | 'commitRange' | 'deployed'
      > & { hasGreen: true })
    | { hasGreen: false },
): SuspectRange {
  if (!regression.hasGreen) return { reason: 'no-baseline', known: {} };
  const baselineRunId = regression.lastGreenRunId;
  const { lastGreenCommit, currentCommit, commitRange, deployed: changes } = regression;
  const deployed = changes
    ? { environment: changes.environment.name, commit: changes.current?.commit ?? null }
    : undefined;
  if (changes?.current) {
    if (changes.range) {
      return {
        from: changes.range.fromSha,
        to: changes.range.toSha,
        repositoryUrl: changes.range.repositoryUrl,
        baselineRunId,
        deployed,
      };
    }
    const known = { baselineRunId, deployed };
    if (changes.baseline) {
      return {
        reason: 'no-changes',
        known: { ...known, range: { from: changes.baseline.commit, to: changes.current.commit } },
      };
    }
    return { reason: 'no-baseline', known };
  }
  if (commitRange) {
    return {
      from: commitRange.fromSha,
      to: commitRange.toSha,
      repositoryUrl: commitRange.repositoryUrl,
      baselineRunId,
      deployed,
    };
  }
  if (lastGreenCommit && lastGreenCommit === currentCommit) {
    return {
      reason: 'no-changes',
      known: { range: { from: lastGreenCommit, to: currentCommit }, baselineRunId, deployed },
    };
  }
  return { reason: 'no-baseline', known: { baselineRunId, deployed } };
}

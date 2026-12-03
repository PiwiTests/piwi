/**
 * What the demo answers for the suspect lines of the modal story's cluster
 * (whose newest failing run carries browser coverage) and of its failing
 * execution, and the canned changes its What changed card diffs. A dev
 * server seeded with the demo data cannot read the demo's repositories, so the
 * screenshot scenes of suspect lines serve these through route interception;
 * `tests/unit/demo-suspect-lines.test.ts` checks that the demo's own handlers
 * answer exactly these, so the scenes show what the live demo shows.
 */
import { DEMO_CLUSTERS, DEMO_EXECUTIONS, DEMO_RUNS } from '../../shared/demo/demo-refs.mjs';
import { SCM_REPOS } from '../../shared/demo/failure-stories.mjs';

const commits = SCM_REPOS[3].commits;
const newest = commits[0];
const oldest = commits[commits.length - 1];

/** The demo's default range for project 3: its oldest commit to its newest. */
export const SUSPECT_SCENE_RANGE = { from: oldest.sha, to: newest.sha };

/** The files the range changes that exist at its head, in the order the demo's aggregate lists them. */
const changedPaths = [
  ...new Set(
    commits
      .slice(0, -1)
      .flatMap((c) => c.files)
      .filter((f) => f.status !== 'removed' && f.status !== 'deleted')
      .map((f) => f.filename),
  ),
];

const suspect = (failing) => ({
  path: 'src/components/modal-controller.ts',
  runtime: 'browser',
  hunk: [4, 5],
  lines: [[4, 5]],
  granularity: 'files',
  failing,
  passing: 0,
  score: 1,
});

/**
 * The failing run tested Integration, whose latest deploy marker named the commit the run built: the newest one
 * before the head commits only the latest runs built.
 */
const deployed = { environment: 'Integration', commit: commits.find((c) => !c.newestRuns).sha };

const summary = (failingWithCoverage) => ({
  changedFiles: 3,
  changedLines: 6,
  hunks: 3,
  executedHunks: 1,
  executedLines: 0,
  failingWithCoverage,
  passingWithCoverage: 3,
});

/** `GET /api/failure-clusters/:id/suspect-lines` of the modal story's cluster in the demo. */
export const SUSPECT_SCENE_CLUSTER = {
  id: DEMO_CLUSTERS['modal-never-opens'],
  answer: {
    available: true,
    range: SUSPECT_SCENE_RANGE,
    deployed,
    summary: summary(2),
    suspects: [suspect(2)],
    changedPaths,
    runId: DEMO_RUNS.componentsModalFailing,
  },
};

/** `GET /api/test-run-cases/:id/suspect-lines` of the modal story's failing execution in the demo. */
export const SUSPECT_SCENE_EXECUTION = {
  id: DEMO_EXECUTIONS.modalNeverOpens,
  answer: {
    available: true,
    range: SUSPECT_SCENE_RANGE,
    deployed,
    summary: summary(1),
    suspects: [suspect(1)],
    changedPaths,
  },
};

/**
 * The cluster's diagnosis context with the demo's What changed: the commits
 * newer than the oldest, their files with the suspect's first, and the range.
 */
export function withSceneChanges(context) {
  const newer = commits.slice(0, -1);
  const files = newer.flatMap((c) => c.files);
  files.sort((a, b) => Number(b.filename === suspect(0).path) - Number(a.filename === suspect(0).path));
  return {
    ...context,
    scmChanges: {
      // Oldest first, as the providers list a range's commits.
      commits: newer.map((c) => ({ sha: c.sha, message: c.message })).reverse(),
      files,
      patchesOmitted: false,
    },
    coverage: {
      ...context.coverage,
      scm: {
        ...context.coverage?.scm,
        hasLastGreen: true,
        hasCommitRange: true,
        baseCommitUsed: null,
        provider: 'github',
        commitsCount: newer.length,
        filesCount: files.length,
        patchedFilesCount: files.filter((f) => f.patch).length,
        patchesOmitted: false,
        patchesTruncated: false,
        baselineKind: 'run-green',
        error: null,
        range: { from: oldest.sha.slice(0, 7), to: newest.sha.slice(0, 7) },
      },
    },
  };
}

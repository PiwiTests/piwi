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
import { FAILURE_STORIES, SCM_REPOS } from '../../shared/demo/failure-stories.mjs';

const commits = SCM_REPOS[3].commits;
/** The run's deployed commit: the newest one before the head commits only the latest runs built. */
const deployedAt = commits.findIndex((c) => !c.newestRuns);
/** The commit the last green run's deploy marker named: the parent of the story's suspect commit. */
const suspectSha = FAILURE_STORIES.find((s) => s.key === 'modal-never-opens').suspectSha;
const baselineAt = commits.findIndex((c) => c.sha === suspectSha) + 1;
const inRange = commits.slice(deployedAt, baselineAt);

/** The range the cluster's suspect lines read: between the deployed commits of the last green run and the run. */
export const SUSPECT_SCENE_RANGE = { from: commits[baselineAt].sha, to: commits[deployedAt].sha };

/** The files the range changes that exist at its head, in the order the demo's aggregate lists them. */
const changedPaths = [
  ...new Set(
    inRange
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

/** The failing run tested Integration, whose latest deploy marker named the commit the run built. */
const deployed = { environment: 'Integration', commit: SUSPECT_SCENE_RANGE.to };

const summary = (failingWithCoverage) => ({
  changedFiles: 2,
  changedLines: 4,
  hunks: 2,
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
    baselineRunId: DEMO_RUNS.componentsModalBaseline,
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
    baselineRunId: DEMO_RUNS.componentsModalBaseline,
    deployed,
    summary: summary(1),
    suspects: [suspect(1)],
    changedPaths,
  },
};

/**
 * A project 3 cluster's diagnosis context with the demo's What changed, as the server diffs it: the range of the
 * cluster's first-seen run, which built its story's suspect commit, from the oldest commit its last green run built.
 * The suspect lines were read on another range (the newest covered run's deploys), so the files keep their order.
 */
export function withSceneChanges(context, clusterId = SUSPECT_SCENE_CLUSTER.id) {
  const story = FAILURE_STORIES.find((s) => s.clusterId === clusterId);
  const to = commits.findIndex((c) => c.sha === story.suspectSha);
  const range = commits.slice(to, -1);
  const files = range.flatMap((c) => c.files);
  return {
    ...context,
    scmChanges: {
      // Oldest first, as the providers list a range's commits.
      commits: range.map((c) => ({ sha: c.sha, message: c.message })).reverse(),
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
        commitsCount: range.length,
        filesCount: files.length,
        patchedFilesCount: files.filter((f) => f.patch).length,
        patchesOmitted: false,
        patchesTruncated: false,
        baselineKind: 'run-green',
        error: null,
        range: { from: commits.at(-1).sha.slice(0, 7), to: story.suspectSha.slice(0, 7) },
      },
    },
  };
}

/**
 * What the demo answers for the Coverage section of `usersTablePageSize` (the users
 * story's failing test, whose run carries server coverage of the web
 * dashboard's ASP.NET Core API): its suspect lines, which mark the files they
 * name, and the source of each covered server file at its blob. A dev server
 * seeded with the demo data cannot read the demo's repositories, so the
 * screenshot scenes and the E2E spec of the section serve these through route
 * interception; `tests/unit/demo-suspect-lines.test.ts` checks that the demo's
 * own handlers answer exactly these, so the scenes show what the live demo
 * shows.
 */
import { DEMO_EXECUTIONS, DEMO_RUNS } from '../../shared/demo/demo-refs.mjs';
import { FAILURE_STORIES, SCM_REPOS, sourceText } from '../../shared/demo/failure-stories.mjs';

const story = FAILURE_STORIES.find((s) => s.key === 'users-table-page-size');
const commits = SCM_REPOS[story.projectId].commits;
const suspectAt = commits.findIndex((c) => c.sha === story.suspectSha);

/** The execution the scenes open: the users story's failing test in its covered run. */
export const COVERAGE_SCENE_EXECUTION = DEMO_EXECUTIONS.usersTablePageSize;

/** A passing test of the same run, `invites a user by email`, which ran five server files by line. */
export const SERVER_COVERAGE_SCENE_EXECUTION = DEMO_EXECUTIONS.inviteUserPassing;

/** The project the execution belongs to. */
export const COVERAGE_SCENE_PROJECT = story.projectId;

/** `GET /api/test-run-cases/:id/suspect-lines` of `COVERAGE_SCENE_EXECUTION` in the demo. */
export const COVERAGE_SCENE_SUSPECT_LINES = {
  available: true,
  // The run tested Integration, whose latest deploy marker named the story's suspect commit, and the last green run's
  // its parent: the range between them is the suspect commit alone.
  range: { from: commits[suspectAt + 1].sha, to: story.suspectSha },
  baselineRunId: DEMO_RUNS.dashboardUsersBaseline,
  deployed: { environment: 'Integration', commit: story.suspectSha },
  summary: {
    changedFiles: 1,
    changedLines: 7,
    hunks: 3,
    executedHunks: 1,
    executedLines: 3,
    failingWithCoverage: 1,
    passingWithCoverage: 12,
  },
  suspects: [
    {
      path: 'api/Users/UsersEndpoints.cs',
      runtime: 'server',
      hunk: [40, 42],
      lines: [[40, 42]],
      granularity: 'lines',
      failing: 1,
      passing: 6,
      score: 0.378,
    },
  ],
  changedPaths: ['api/Users/UsersEndpoints.cs'],
};

/**
 * `GET /api/projects/5/source?path=&blob=` in the demo: the covered server
 * file's content when the blob is the one its run's coverage names, else null.
 */
export function coverageSceneSource(path, blob) {
  const file = story.runCoverage.find((f) => f.path === path && f.blob === blob);
  return file ? { path, blob, content: sourceText(path) } : null;
}

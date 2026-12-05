import { parseProjectRunScope } from '#shared/project-run-scope';
import { requireProjectAccess, requireRouteId } from '../../../utils/project-access';
import { optionalIntQuery } from '../../../utils/query-params';
import { getDatabase } from '../../../database';
import {
  FAILURE_GRID_MAX_RUNS,
  FAILURE_GRID_MAX_TESTS,
  FAILURE_GRID_RUNS,
  FAILURE_GRID_TESTS,
  getProjectFailureGrid,
} from '#shared/handlers/failure-grid';

defineRouteMeta({
  openAPI: {
    tags: ['Analytics'],
    summary: 'Failing tests by run',
    description:
      'The project’s last finished runs in its run scope, oldest first (`runs`: `{ id, startTime, status, branch, failedTests }`), and the tests that failed in the most of them, then those that passed only on a retry in the most (`tests`: `{ testCaseId, title, filePath, failedRuns, flakyRuns, outcomes }`). `outcomes` holds the test’s outcome in each run, in the order of `runs`: `failed`, `flaky`, `passed`, `skipped`, `didnotrun`, `interrupted`, or null when the run did not report it; a test run in several browser projects or repetitions shows its worst. Lab runs (Flake Lab, probes, bisects) are left out.',
    parameters: [
      { name: 'id', in: 'path', required: true, schema: { type: 'integer' } },
      {
        name: 'environments',
        in: 'query',
        required: false,
        schema: { type: 'string' },
        description:
          'Run scope: comma-separated environments; only their runs count. Without it, the project’s default environment when it has one, unless `allEnvironments`. Any of `environments`, `allEnvironments`, `branches` or `allBranches` makes the request read the project page’s run scope.',
      },
      {
        name: 'allEnvironments',
        in: 'query',
        required: false,
        schema: { type: 'boolean', default: false },
        description: 'Run scope: with no `environments`, count every environment instead of the default environment.',
      },
      {
        name: 'branches',
        in: 'query',
        required: false,
        schema: { type: 'string' },
        description:
          'Run scope: comma-separated branches; only their runs count. Without it, the project’s default branch and runs with no branch count, unless `allBranches`.',
      },
      {
        name: 'allBranches',
        in: 'query',
        required: false,
        schema: { type: 'boolean', default: false },
        description: 'Run scope: with no `branches`, count every branch instead of the default branch.',
      },
      {
        name: 'fullRunsOnly',
        in: 'query',
        required: false,
        schema: { type: 'boolean', default: true },
        description: 'Run scope: only full-suite runs count; `false` adds partial runs.',
      },
      {
        name: 'runs',
        in: 'query',
        required: false,
        schema: { type: 'integer', default: FAILURE_GRID_RUNS, maximum: FAILURE_GRID_MAX_RUNS },
        description: 'How many of the latest runs are columns.',
      },
      {
        name: 'tests',
        in: 'query',
        required: false,
        schema: { type: 'integer', default: FAILURE_GRID_TESTS, maximum: FAILURE_GRID_MAX_TESTS },
        description: 'How many tests are rows.',
      },
    ],
    'x-required-permission': 'project:read',
  },
});

export default eventHandler(async (event) => {
  const id = requireRouteId(event, 'id', 'project ID');
  await requireProjectAccess(event, id);
  const runs = optionalIntQuery(event, 'runs', { default: FAILURE_GRID_RUNS, min: 1, max: FAILURE_GRID_MAX_RUNS });
  const tests = optionalIntQuery(event, 'tests', { default: FAILURE_GRID_TESTS, min: 1, max: FAILURE_GRID_MAX_TESTS });
  const db = await getDatabase();
  try {
    return await getProjectFailureGrid(db, id, { runs, tests, scope: parseProjectRunScope(getQuery(event)) });
  } catch (e: any) {
    if (e?.message === 'Project not found') throw apiError({ statusCode: 404, message: 'Project not found' });
    throw e;
  }
});

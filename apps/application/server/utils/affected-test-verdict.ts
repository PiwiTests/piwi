/**
 * What a run shows about a test a failure cluster affected, in the Playwright
 * projects the test failed in. Fix verification reads the finished run with it,
 * and the count of quiet runs of a flaky cluster reads the runs before.
 */
import type { RunMetadata } from './run-json-types';
import { isPassedOrFailedStatus, testKey, testOutcomes } from '#shared/utils/test-counts';

/** The Playwright projects a test last failed in; `anyProject` when a failure there named none. */
export interface FailedProjects {
  projects: ReadonlySet<string>;
  anyProject: boolean;
}

/** The outcomes of a run's tests, and the Playwright projects its config lists. */
export interface RunOutcomes {
  /** Each test's outcome per Playwright project, by `testKey`; a skipped or unrun test has none. */
  byTest: Map<string, string>;
  ranCaseIds: Set<number>;
  passedCaseIds: Set<number>;
  /** Whether or not the run ran them; null when it did not send them. */
  configuredProjects: Set<string> | null;
}

/**
 * The names of the Playwright projects a run's config lists
 * (`metadata.htmlReport.projects[].name`), including those the run left out
 * (a `--project` filter, or `default: false`); null when the run's metadata
 * carries none.
 */
function configuredProjectNames(meta: RunMetadata | null): Set<string> | null {
  const names = (meta?.htmlReport?.projects ?? [])
    .map((project) => project?.name)
    .filter((name): name is string => typeof name === 'string');
  return names.length > 0 ? new Set(names) : null;
}

/** The outcomes of a run, from its result rows and its metadata. */
export function readRunOutcomes(rows: Parameters<typeof testOutcomes>[0], meta: RunMetadata | null): RunOutcomes {
  const run: RunOutcomes = {
    byTest: new Map(),
    ranCaseIds: new Set(),
    passedCaseIds: new Set(),
    configuredProjects: configuredProjectNames(meta),
  };
  for (const outcome of testOutcomes(rows)) {
    if (!isPassedOrFailedStatus(outcome.status)) continue;
    run.byTest.set(testKey(outcome), outcome.status);
    run.ranCaseIds.add(outcome.testCaseId);
    if (outcome.status === 'passed') run.passedCaseIds.add(outcome.testCaseId);
  }
  return run;
}

/** The projects `failedIn` names that the run's config lists: the ones its result answers for. */
function listedProjects(run: RunOutcomes, failedIn: FailedProjects): string[] {
  return [...failedIn.projects].filter(
    (browserName) => run.configuredProjects == null || run.configuredProjects.has(browserName),
  );
}

/**
 * Whether the test's result in `browserName` answers for its failure: in a
 * project it failed in, or in any when the failure's project is unknown or the
 * run's config lists none of them.
 */
export function answersFailure(run: RunOutcomes, failedIn: FailedProjects, browserName: string | null): boolean {
  const listed = listedProjects(run, failedIn);
  return failedIn.anyProject || listed.length === 0 || (browserName != null && listed.includes(browserName));
}

/**
 * What the run shows about one affected test: it `holds` when it passed in each
 * project it last failed in that the run ran, it is `unproven` when the run did
 * not run it at all or it did not pass in one of those projects, and it is
 * `silent` when the run ran it only in other projects (another CI job's, or one
 * the test never failed in). Only the projects the run's config lists count; a
 * failure whose project is unknown, or whose projects the run's config all
 * leaves out, is answered by a pass in any project.
 */
export function affectedTestVerdict(
  run: RunOutcomes,
  testCaseId: number,
  failedIn: FailedProjects,
): 'holds' | 'unproven' | 'silent' {
  if (!run.ranCaseIds.has(testCaseId)) return 'unproven';
  const listed = listedProjects(run, failedIn);
  const ran = listed.filter((browserName) => run.byTest.has(testKey({ testCaseId, browserName })));
  if (ran.some((browserName) => run.byTest.get(testKey({ testCaseId, browserName })) !== 'passed')) return 'unproven';
  if (failedIn.anyProject || listed.length === 0) return run.passedCaseIds.has(testCaseId) ? 'holds' : 'unproven';
  return ran.length > 0 ? 'holds' : 'silent';
}

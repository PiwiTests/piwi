/**
 * The tests a re-run of a failure cluster runs, chosen once for every surface
 * that re-runs it: the CI dispatch, the fix plan's verify command and its
 * reproduction, the cluster page's copied command and the desktop app's run.
 * Lives in `shared/handlers` so the server and the demo read it the same way.
 */
import { desc, eq } from 'drizzle-orm';
import { testCases, testRunsCases } from '../../server/database/schema';
import type { RetryCase } from '#shared/retry-command';
import { MAX_RERUN_TESTS } from '#shared/ci-dispatch-request';
import { splitSuitePath } from '#shared/utils/suites';
import type { DrizzleDB } from './db';
import { sharedLineResults, type ResultLine } from './shared-lines';

export { MAX_RERUN_TESTS };

/**
 * Each affected test of the cluster in each Playwright project it failed in, at
 * the line of its latest failure there, newest first, at most
 * {@link MAX_RERUN_TESTS} cases. A case is marked `sharedLine` when another
 * test of that failure's run, in the same project, is declared on the same line.
 */
export async function clusterRerunCases(db: DrizzleDB, clusterId: number): Promise<RetryCase[]> {
  const rows = await db
    .select({
      testCaseId: testRunsCases.testCaseId,
      testRunId: testRunsCases.testRunId,
      line: testRunsCases.line,
      projectName: testRunsCases.browserName,
      title: testCases.title,
      suitePath: testCases.suitePath,
      projectId: testCases.projectId,
      filePath: testCases.filePath,
    })
    .from(testRunsCases)
    .innerJoin(testCases, eq(testRunsCases.testCaseId, testCases.id))
    .where(eq(testRunsCases.failureClusterId, clusterId))
    .orderBy(desc(testRunsCases.createdAt), desc(testRunsCases.id))
    .limit(MAX_RERUN_TESTS * 10);
  const latest = new Map<string, ResultLine & { case: RetryCase }>();
  for (const r of rows) {
    const key = `${r.testCaseId}|${r.projectName ?? ''}`;
    if (r.testCaseId == null || latest.has(key)) continue;
    const suitePath = splitSuitePath(r.suitePath);
    latest.set(key, {
      testCaseId: r.testCaseId,
      testRunId: r.testRunId,
      projectId: r.projectId,
      filePath: r.filePath,
      line: r.line,
      projectName: r.projectName || null,
      case: {
        filePath: r.filePath,
        title: r.title,
        line: r.line,
        projectName: r.projectName || null,
        suitePath: suitePath.length > 0 ? suitePath : null,
      },
    });
    if (latest.size >= MAX_RERUN_TESTS) break;
  }
  const failures = [...latest.values()];
  const shared = await sharedLineResults(db, failures);
  return failures.map((f) => (shared.has(f) ? { ...f.case, sharedLine: true } : f.case));
}

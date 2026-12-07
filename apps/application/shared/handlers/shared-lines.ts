/**
 * Whether a test result shares its line with another test of its run: a loop that declares a test in several
 * describe blocks gives every copy the same file and line. A command that names such a test by its line selects
 * every copy, so the retry commands add its full title (`RetryCase.sharedLine`).
 */
import { and, eq, inArray } from 'drizzle-orm';
import { testCases, testRunsCases } from '../../server/database/schema';
import type { DrizzleDB } from './db';

/** A test result, by its run, its test case, its Piwi project, its spec file, its line and its Playwright project. */
export interface ResultLine {
  testRunId: number;
  testCaseId: number;
  /** The Piwi project of the test case, which with the file path finds the file's tests through their index. */
  projectId: number;
  filePath: string;
  line: number | null;
  projectName: string | null;
}

/** The results another test of the same run, file, line and Playwright project was declared beside. */
export async function sharedLineResults<T extends ResultLine>(db: DrizzleDB, results: readonly T[]): Promise<Set<T>> {
  const withLine = results.filter((r) => r.line != null);
  if (withLine.length === 0) return new Set();
  // The spec files' test cases first, through their index, then each one's results in the runs, through theirs.
  const fileCases = db
    .select({ id: testCases.id })
    .from(testCases)
    .where(
      and(
        inArray(testCases.projectId, [...new Set(withLine.map((r) => r.projectId))]),
        inArray(testCases.filePath, [...new Set(withLine.map((r) => r.filePath))]),
      ),
    );
  const sameLines = await db
    .select({
      testRunId: testRunsCases.testRunId,
      testCaseId: testRunsCases.testCaseId,
      line: testRunsCases.line,
      projectName: testRunsCases.browserName,
      filePath: testCases.filePath,
    })
    .from(testRunsCases)
    .innerJoin(testCases, eq(testRunsCases.testCaseId, testCases.id))
    .where(
      and(
        inArray(testRunsCases.testRunId, [...new Set(withLine.map((r) => r.testRunId))]),
        inArray(testRunsCases.testCaseId, fileCases),
        inArray(testRunsCases.line, [...new Set(withLine.map((r) => r.line!))]),
      ),
    );
  return new Set(
    withLine.filter((r) =>
      sameLines.some(
        (o) =>
          o.testRunId === r.testRunId &&
          o.line === r.line &&
          o.testCaseId !== r.testCaseId &&
          o.filePath === r.filePath &&
          (o.projectName || null) === (r.projectName || null),
      ),
    ),
  );
}

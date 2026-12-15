/**
 * The tests a project's results put first in Run on change's turns: those whose last result failed, then those flaky
 * among their latest executions, read from `getProjectTestCases` (its latest run's status, and its status). The
 * desktop app reads them in its own results, and a team instance answers them to a connected app.
 */
import { and, eq, exists, sql } from 'drizzle-orm';
import {
  MAX_TEAM_HISTORY_FILES,
  MAX_TEAM_HISTORY_TESTS,
  specFileName,
  type StoredTestTurn,
  type TeamTestHistory,
} from '#shared/desktop-tests';
import type { DrizzleDB } from '#shared/handlers/db';
import { notLabExecutionInProject } from '#shared/handlers/probes';
import { testCases, testRunsCases } from '../database/schema';
import { splitSuitePath } from '#shared/utils/suites';

/** The last results of a test that put it in the first turn. */
const LAST_FAILED = new Set(['failed', 'timedOut', 'timedout']);

/** A test as `getProjectTestCases` lists it, the fields a turn reads. */
interface CatalogRow {
  filePath: string;
  suitePath: string;
  title: string;
  status: string;
  lastStatus: string | null;
}

/** The turn a stored test goes in: failed when its last result failed, else flaky when its status is; null otherwise. */
export function storedTurnOf(row: Pick<CatalogRow, 'status' | 'lastStatus'>): StoredTestTurn['status'] | null {
  if (row.lastStatus !== null && LAST_FAILED.has(row.lastStatus)) return 'failed';
  return row.status === 'flaky' ? 'flaky' : null;
}

/** A listed test as a turn names it; null for a test no turn puts first. */
function turnOf(row: CatalogRow): StoredTestTurn | null {
  const status = storedTurnOf(row);
  return status ? { filePath: row.filePath, titles: [...splitSuitePath(row.suitePath), row.title], status } : null;
}

/** How many tests one read of the catalog lists. */
const PAGE = 1000;

/** Every test of spec `file` (stored under that path or a folder above it), the turn of each that has one. */
export async function storedTestsOfFile(
  db: DrizzleDB,
  projectId: number,
  file: string,
): Promise<Array<{ filePath: string; turn: StoredTestTurn | null }>> {
  const { getProjectTestCases } = await import('#shared/handlers/projects');
  const { items } = await getProjectTestCases(db, projectId, { file, limit: PAGE, sort: 'file', dir: 'asc' });
  return (items as CatalogRow[]).map((row) => ({ filePath: row.filePath, turn: turnOf(row) }));
}

/** A project's tests that failed last or are flaky, `MAX_TEAM_HISTORY_TESTS` at most, as a team instance answers them. */
export async function teamTestHistory(db: DrizzleDB, projectId: number): Promise<TeamTestHistory> {
  const { getProjectTestCases } = await import('#shared/handlers/projects');
  const tests: StoredTestTurn[] = [];
  let truncated = false;
  for (let offset = 0; ; offset += PAGE) {
    const { items, total } = await getProjectTestCases(db, projectId, {
      statuses: ['failed', 'flaky'],
      limit: PAGE,
      offset,
      sort: 'file',
      dir: 'asc',
    });
    for (const row of items as CatalogRow[]) {
      const turn = turnOf(row);
      if (!turn) continue;
      if (tests.length === MAX_TEAM_HISTORY_TESTS) {
        truncated = true;
        break;
      }
      tests.push(turn);
    }
    if (truncated || items.length < PAGE || offset + PAGE >= total) break;
  }
  const names = new Set(tests.map((t) => specFileName(t.filePath)));
  const files = new Set(tests.map((t) => t.filePath));
  if (names.size) {
    for (const { filePath } of await storedSpecPaths(db, projectId)) {
      if (files.has(filePath) || !names.has(specFileName(filePath))) continue;
      if (files.size === MAX_TEAM_HISTORY_FILES) {
        truncated = true;
        break;
      }
      files.add(filePath);
    }
  }
  return { tests, files: [...files], truncated };
}

/** The spec paths of a project's tests that ran outside lab runs. */
function storedSpecPaths(db: DrizzleDB, projectId: number): Promise<Array<{ filePath: string }>> {
  return db
    .selectDistinct({ filePath: testCases.filePath })
    .from(testCases)
    .where(
      and(
        eq(testCases.projectId, projectId),
        exists(
          db
            .select({ one: sql`1` })
            .from(testRunsCases)
            .where(
              and(
                eq(testRunsCases.testCaseId, testCases.id),
                notLabExecutionInProject(projectId, testRunsCases.testRunId),
              ),
            ),
        ),
      ),
    );
}

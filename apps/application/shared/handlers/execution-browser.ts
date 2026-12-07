import { sql } from 'drizzle-orm';
import { testRunsCases } from '../../server/database/schema';

/**
 * An execution's Playwright project, `''` for an execution without one, written as SQLite's unique index of
 * `test_runs_cases` writes it (`idx_test_runs_cases_run_browser`). A query that reads only this, the run, the test
 * case and the row's id reads SQLite's index alone, never the row, whose `browser_name` is stored after the steps.
 * PostgreSQL reads it from the row, which keeps the steps apart.
 */
export const executionBrowserKey = sql<string>`(CASE WHEN ${testRunsCases.browserName} IS NULL THEN '' ELSE ${testRunsCases.browserName} END)`;

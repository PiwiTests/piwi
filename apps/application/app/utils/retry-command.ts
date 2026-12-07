/**
 * Retry-command helpers live in `#shared/retry-command` so the server can build
 * the fix plan's verify command with the same builder the UI uses. Re-exported
 * here for the app's `~/utils/retry-command` imports, with the conversion of a
 * run's execution row into the case a re-run names.
 */
import type { TestCaseResult } from '~~/types/api';
import { lineKey, sharedLineKeys, type RetryCase } from '#shared/retry-command';

export {
  buildRetryCommand,
  escapeGrep,
  fullTitlePattern,
  isSpecFilter,
  NO_RETRY_COMMAND,
  RETRY_OPTION_LIMITS,
  retryCommandNames,
  retryProjects,
  specPattern,
  specTitlePattern,
  toPosixPath,
} from '#shared/retry-command';
export type { RetryMode, RetryCase, RetryRunMode, RetryRunOptions, RetryTraceMode } from '#shared/retry-command';

/**
 * An execution row of a run as the case a re-run names: its file, line, title, `describe` titles and Playwright
 * project, and whether another test of its run shares its line, when `sharedLines` (`runSharedLines`) says so.
 */
export function retryCaseOf(tc: TestCaseResult, sharedLines?: ReadonlySet<string>): RetryCase {
  const c: RetryCase = {
    filePath: (tc.filePath || tc.location?.split(':')[0]) ?? '',
    title: tc.title,
    line: tc.location ? parseInt(tc.location.split(':')[1] ?? '', 10) || null : null,
    projectName: (tc.browser as { projectName?: string } | null)?.projectName || null,
    suitePath: tc.suitePath?.length ? tc.suitePath : null,
  };
  return sharedLines?.has(lineKey(c)) ? { ...c, sharedLine: true } : c;
}

/** The lines of a run's rows that several of its tests share (`sharedLineKeys`), for `retryCaseOf`. */
export function runSharedLines(rows: readonly TestCaseResult[]): Set<string> {
  return sharedLineKeys(rows.map((tc) => retryCaseOf(tc)));
}

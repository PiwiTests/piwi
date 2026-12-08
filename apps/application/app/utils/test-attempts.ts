import type { TestCaseResult } from '~~/types/api';
import { joinSuitePath } from '#shared/utils/suites';

/** What names a test in a run while it streams: a live event carries a null `suitePath` for a test outside any `describe`. */
type LiveCaseFields = Pick<TestCaseResult, 'title' | 'location' | 'browser' | 'repeatEachIndex'> & {
  suitePath?: string[] | null;
};

/**
 * The identity every attempt of one repetition of a test in a run shares: the
 * persisted test case, its browser project and its `--repeat-each` repetition
 * once known, else the streaming key (title, `describe` titles, location,
 * browser and repetition), so live placeholder rows and finished attempt rows
 * group alike. A run stores one row per attempt, and each repetition is a test
 * result of its own.
 */
export function testAttemptKey(tc: LiveCaseFields & Pick<TestCaseResult, 'testCaseId'>): string {
  const browser = browserKey(tc.browser);
  const repeat = tc.repeatEachIndex ?? 0;
  return tc.testCaseId > 0
    ? `c${tc.testCaseId}\x00${browser}\x00${repeat}`
    : `${tc.title}\x00${joinSuitePath(tc.suitePath)}\x00${tc.location}\x00${browser}\x00${repeat}`;
}

/**
 * The key the live run page matches a streamed test's `test-begin` and
 * `test-completed` events on: its title, `describe` titles, location, browser
 * project and repetition. The `describe` titles tell apart the copies of a test
 * a loop declares on one line in several `describe` blocks. A test's retries
 * share the key, so a later attempt updates the row of the earlier one, and a
 * row loaded from the database (whose browser object PostgreSQL returns with
 * its keys in another order) matches its stream.
 */
export function liveCaseKey(tc: LiveCaseFields): string {
  return `${tc.title}@@${joinSuitePath(tc.suitePath)}@@${tc.location}@@${browserKey(tc.browser)}@@${tc.repeatEachIndex ?? 0}`;
}

/**
 * Whether an attempt is running and the server said it is stuck (`#shared/stuck-tests`): its row's **Stuck?** badge,
 * its amber bar on the Timeline and `is:stuck` in the test search.
 */
export function isStuckAttempt(tc: Pick<TestCaseResult, 'status' | 'stuck'>): boolean {
  return tc.status === 'running' && tc.stuck != null;
}

/** The Playwright project an attempt ran in, the identity of its browser. */
function browserKey(browser: TestCaseResult['browser']): string {
  return browser?.projectName ?? browser?.browserName ?? '';
}

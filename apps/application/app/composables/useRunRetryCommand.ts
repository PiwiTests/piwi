import type { TestCaseResult } from '~~/types/api';
import type { RetryCase } from '~/utils/retry-command';
import { buildRetryCommand, NO_RETRY_COMMAND, retryCaseOf, retryProjects, runSharedLines } from '~/utils/retry-command';
import { liveCaseKey } from '~/utils/test-attempts';
import { isFlakyExecution } from '#shared/utils/test-counts';

/**
 * The run page's retry command, derived once from the run's execution rows so
 * every "Copy retry command" button on the page copies the same command for the
 * same failing set. The mode is page-level state shared by all callers.
 *
 * Each set holds one case per test and Playwright project, judged on the final
 * attempt (highest retry index) of each of its `--repeat-each` repetitions: the
 * failing set takes the tests with a repetition that failed or timed out, the
 * rows the Tests list selects, so a test that passed on retry is never re-run; the
 * flaky set the ones that passed after an earlier attempt failed (`isFlakyExecution`); the
 * whole set every test that was not skipped. File, line and project come from the row
 * itself, with its full title when another test of the run shares its line (a test
 * declared in a loop), which makes the command exact. The naming mode and the run options are the
 * page's shared choices (`useRetryOptions`). The command copied starts with the project's run variables, and with
 * an environment's when `environmentId` names one (`useProjectRunVariables`).
 */
export function useRunRetryCommand(
  testCases: MaybeRefOrGetter<TestCaseResult[] | null | undefined>,
  projectId?: MaybeRefOrGetter<number | null | undefined>,
  environmentId?: MaybeRefOrGetter<number | null | undefined>,
) {
  const { mode, optionsFor } = useRetryOptions();
  const runVariables = useProjectRunVariables(
    () => toValue(projectId),
    () => toValue(environmentId),
  );

  // A row not stored yet (a running test of a live run) has no test case: its title, `describe` titles and line name it.
  const testKeyOf = (tc: TestCaseResult) =>
    tc.testCaseId > 0
      ? `c${tc.testCaseId}|${(tc.browser as { projectName?: string } | null)?.projectName ?? ''}`
      : liveCaseKey({ ...tc, repeatEachIndex: 0 });

  const finalAttempts = computed<TestCaseResult[]>(() => {
    const finalAttempt = new Map<string, TestCaseResult>();
    for (const tc of toValue(testCases) ?? []) {
      const key = `${testKeyOf(tc)}|${tc.repeatEachIndex ?? 0}`;
      const prev = finalAttempt.get(key);
      if (!prev || (tc.retries ?? 0) > (prev.retries ?? 0)) finalAttempt.set(key, tc);
    }
    return [...finalAttempt.values()];
  });

  /** The lines several tests of the run share: a test declared in a loop, whose command adds its full title. */
  const sharedLines = computed(() => runSharedLines(toValue(testCases) ?? []));

  /** One case per test and project among the final attempts `keep` selects, whichever repetition it came from. */
  const casesWhere = (keep: (tc: TestCaseResult) => boolean): RetryCase[] => {
    const cases = new Map<string, RetryCase>();
    for (const tc of finalAttempts.value) if (keep(tc)) cases.set(testKeyOf(tc), retryCaseOf(tc, sharedLines.value));
    return [...cases.values()];
  };

  const failedCases = computed<RetryCase[]>(() => casesWhere((tc) => isFailedStatus(tc.status)));
  const flakyCases = computed<RetryCase[]>(() => casesWhere(isFlakyExecution));
  const allCases = computed<RetryCase[]>(() =>
    casesWhere((tc) => !['skipped', 'fixme'].includes(statusPaletteKey(tc.status))),
  );

  /** Every test of the run, skipped ones included, as a run request for all its tests resolves them. */
  const everyCase = computed<RetryCase[]>(() => casesWhere(() => true));

  /** The Playwright projects the failing tests ran in, the ones the command can name. */
  const projects = computed(() => retryProjects(failedCases.value));

  const command = computed(() =>
    runVariables.command(
      buildRetryCommand(failedCases.value, { mode: mode.value, options: optionsFor(projects.value) }),
    ),
  );

  const { copy, copied } = useCopy();
  const toast = useToast();
  async function copyCommand() {
    await runVariables.ready();
    if (command.value) copy(command.value, { toast: 'Retry command copied' });
    else toast.add({ title: NO_RETRY_COMMAND, color: 'neutral' });
  }

  const title = computed(() => (copied.value ? 'Copied!' : copyPreview(command.value)));

  return { mode, failedCases, flakyCases, allCases, everyCase, projects, command, copyCommand, copied, title };
}

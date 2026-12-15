import { describe, expect, test } from 'vitest';
import {
  CHECK_SUMMARY_MAX,
  buildCheckAnnotations,
  buildCheckRunOutput,
  checkRunConclusion,
  checkRunProgressOutput,
  closingCheckConclusion,
  repositoryFilePath,
  type AnnotatedTest,
  type PrSummaryInput,
} from '#shared/pr-feedback';

function summary(overrides: Partial<PrSummaryInput> = {}): PrSummaryInput {
  return {
    runId: 42,
    runUrl: 'https://piwi.example.com/test-runs/42',
    projectName: 'checkout',
    status: 'passed',
    totalTests: 120,
    passedTests: 120,
    failedTests: 0,
    flakyTests: 0,
    durationMs: 65_000,
    newRegressions: [],
    preExisting: [],
    flaky: [],
    newClusters: [],
    fixedClusters: [],
    wastedMinutes: null,
    hasBaseline: true,
    ...overrides,
  };
}

function annotated(overrides: Partial<AnnotatedTest> = {}): AnnotatedTest {
  return {
    title: 'applies the discount code',
    filePath: 'tests/checkout.spec.ts',
    line: 12,
    message: 'TimeoutError: locator.click: Timeout 30000ms exceeded',
    flaky: false,
    ...overrides,
  };
}

describe('checkRunConclusion', () => {
  test('follows the run', () => {
    expect(checkRunConclusion(summary(), false)).toBe('success');
    expect(checkRunConclusion(summary({ status: 'failed', failedTests: 2, passedTests: 118 }), false)).toBe('failure');
    expect(checkRunConclusion(summary({ status: 'timedout' }), false)).toBe('timed_out');
    expect(checkRunConclusion(summary({ status: 'interrupted' }), false)).toBe('cancelled');
  });

  test('passes a run whose only failures are quarantined', () => {
    const run = summary({ status: 'failed', failedTests: 2, passedTests: 118, quarantinedFailures: 2 });
    expect(checkRunConclusion(run, false)).toBe('success');
    expect(checkRunConclusion({ ...run, quarantineFailsStatus: true }, false)).toBe('failure');
  });

  test('reports anything but a success as neutral when asked', () => {
    expect(checkRunConclusion(summary(), true)).toBe('success');
    expect(checkRunConclusion(summary({ status: 'failed', failedTests: 1, passedTests: 119 }), true)).toBe('neutral');
    expect(checkRunConclusion(summary({ status: 'timedout' }), true)).toBe('neutral');
  });
});

describe('closingCheckConclusion', () => {
  test('names how a run with no verdict ended', () => {
    expect(closingCheckConclusion('cancelled')).toBe('cancelled');
    expect(closingCheckConclusion(null)).toBe('cancelled');
    expect(closingCheckConclusion('interrupted')).toBe('timed_out');
    expect(closingCheckConclusion('timedout')).toBe('timed_out');
    expect(closingCheckConclusion('passed')).toBe('neutral');
  });

  test('fails a run that failed, or ended any other way, so a required check never passes it', () => {
    expect(closingCheckConclusion('failed')).toBe('failure');
    expect(closingCheckConclusion('ended')).toBe('failure');
  });
});

describe('buildCheckRunOutput', () => {
  test('titles the counts and carries the comment without its marker', () => {
    const output = buildCheckRunOutput(summary({ passedTests: 110, failedTests: 2, flakyTests: 1, skippedTests: 7 }));
    expect(output.title).toBe('110 passed, 2 failed, 1 flaky, 7 skipped');
    expect(output.summary).toContain('Piwi — checkout');
    expect(output.summary).not.toContain('<!--');
  });

  test('titles a job that failed before its tests', () => {
    const output = buildCheckRunOutput(
      summary({ status: 'failed', totalTests: 0, passedTests: 0, declaredReason: 'npm ci failed' }),
    );
    expect(output.title).toBe('The job failed before the tests');
  });

  test('cuts the summary to what GitHub keeps, linking the whole run', () => {
    const failures = Array.from({ length: 400 }, (_, i) => ({
      title: `test ${i} ${'x'.repeat(150)}`,
      filePath: `tests/t${i}.spec.ts`,
      errorExcerpt: 'y'.repeat(200),
      executionId: i,
    }));
    const output = buildCheckRunOutput(
      summary({
        status: 'failed',
        failedTests: 400,
        passedTests: 0,
        totalTests: 400,
        preExisting: failures,
        projectName: 'p'.repeat(70_000),
      }),
    );
    expect(output.summary.length).toBeLessThanOrEqual(CHECK_SUMMARY_MAX);
    expect(output.summary).toContain('[the whole run](https://piwi.example.com/test-runs/42)');
  });
});

describe('checkRunProgressOutput', () => {
  const tally = { totalTests: 400, passedTests: 0, failedTests: 0, skippedTests: 0, didNotRunTests: 0 };

  test('says how far the run is', () => {
    expect(checkRunProgressOutput(tally, 'https://piwi.example.com/test-runs/42').title).toBe(
      'Running: 0 of 400 tests',
    );
    expect(checkRunProgressOutput({ ...tally, passedTests: 118, failedTests: 2 }, 'u').title).toBe(
      'Running: 120 of 400 tests, 2 failed',
    );
  });

  test('says Starting before anything is known', () => {
    expect(checkRunProgressOutput({ ...tally, totalTests: 0 }, 'u').title).toBe('Running: Starting');
  });
});

describe('repositoryFilePath', () => {
  test('joins the repository root with the test path, in forward slashes', () => {
    expect(repositoryFilePath('e2e', 'tests/checkout.spec.ts')).toBe('e2e/tests/checkout.spec.ts');
    expect(repositoryFilePath(null, 'tests\\checkout.spec.ts')).toBe('tests/checkout.spec.ts');
    expect(repositoryFilePath('apps/web/', './tests/../specs/a.spec.ts')).toBe('apps/web/specs/a.spec.ts');
  });

  test('refuses a path that leaves the repository', () => {
    expect(repositoryFilePath('', '../outside.spec.ts')).toBeNull();
    expect(repositoryFilePath('e2e', '../../outside.spec.ts')).toBeNull();
    expect(repositoryFilePath(null, '/home/ci/tests/a.spec.ts')).toBeNull();
    expect(repositoryFilePath(null, 'C:/tests/a.spec.ts')).toBeNull();
    expect(repositoryFilePath(null, '')).toBeNull();
  });
});

describe('buildCheckAnnotations', () => {
  test('annotates each failure on its line, then each flaky test as a warning', () => {
    const annotations = buildCheckAnnotations(
      [annotated({ flaky: true, title: 'retries the payment', line: 30, message: null }), annotated()],
      'e2e',
      { max: 50, flaky: true },
    );
    expect(annotations).toEqual([
      {
        path: 'e2e/tests/checkout.spec.ts',
        start_line: 12,
        end_line: 12,
        annotation_level: 'failure',
        title: 'applies the discount code',
        message: 'TimeoutError: locator.click: Timeout 30000ms exceeded',
      },
      {
        path: 'e2e/tests/checkout.spec.ts',
        start_line: 30,
        end_line: 30,
        annotation_level: 'warning',
        title: 'Flaky: retries the payment',
        message: 'Passed after an earlier attempt failed.',
      },
    ]);
  });

  test('leaves the flaky tests out when asked, and caps the count, failures first', () => {
    const tests = [annotated({ flaky: true }), annotated(), annotated({ title: 'second failure' })];
    expect(buildCheckAnnotations(tests, '', { max: 50, flaky: false }).map((a) => a.annotation_level)).toEqual([
      'failure',
      'failure',
    ]);
    expect(buildCheckAnnotations(tests, '', { max: 1, flaky: true }).map((a) => a.title)).toEqual([
      'applies the discount code',
    ]);
    expect(buildCheckAnnotations(tests, '', { max: 0, flaky: true })).toEqual([]);
  });

  test('puts a test without a line on the first line, and skips one outside the repository', () => {
    const annotations = buildCheckAnnotations(
      [annotated({ line: null }), annotated({ filePath: '../elsewhere.spec.ts' })],
      '',
      { max: 50, flaky: true },
    );
    expect(annotations).toHaveLength(1);
    expect(annotations[0]!.start_line).toBe(1);
  });

  test('makes none for a run that does not say where its test paths start in the repository', () => {
    expect(buildCheckAnnotations([annotated()], null, { max: 50, flaky: true })).toEqual([]);
    expect(buildCheckAnnotations([annotated()], undefined, { max: 50, flaky: true })).toEqual([]);
  });

  test('cuts the title and the message to what GitHub takes', () => {
    const [annotation] = buildCheckAnnotations([annotated({ title: 't'.repeat(400), message: 'm'.repeat(9000) })], '', {
      max: 50,
      flaky: true,
    });
    expect(annotation!.title).toHaveLength(255);
    expect(annotation!.message).toHaveLength(4000);
  });
});

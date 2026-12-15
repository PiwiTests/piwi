import { describe, expect, test } from 'vitest';
import {
  buildCommitStatus,
  buildPrComment,
  isFailingRun,
  prCommentMarker,
  runHeadCommit,
  runSuite,
  withSuite,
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

const HEAD = 'a'.repeat(40);
const MERGE = 'b'.repeat(40);

describe('prCommentMarker', () => {
  test('names the project, and the suite when there is one', () => {
    expect(prCommentMarker(3, null)).toBe('<!-- piwi-dashboard:run-summary project=3 -->');
    expect(prCommentMarker(3, 'smoke')).toBe('<!-- piwi-dashboard:run-summary project=3 suite=smoke -->');
  });

  test('keeps two projects and two suites apart', () => {
    const markers = [
      prCommentMarker(1, null),
      prCommentMarker(2, null),
      prCommentMarker(1, 'smoke'),
      prCommentMarker(1, 'full'),
    ];
    expect(new Set(markers).size).toBe(4);
  });

  test('writes a suite so it can end neither the HTML comment nor a Markdown link title', () => {
    const marker = prCommentMarker(1, 'a --> b "c" (d)');
    expect(marker.slice(0, -4)).not.toContain('-->');
    expect(marker).toBe('<!-- piwi-dashboard:run-summary project=1 suite=a%20--%3E%20b%20%22c%22%20%28d%29 -->');
  });
});

describe('runSuite', () => {
  test('reads metadata.suite on one line', () => {
    expect(runSuite({ suite: '  smoke\n tests ' })).toBe('smoke tests');
    expect(runSuite({ suite: 'x'.repeat(300) })).toHaveLength(100);
  });

  test('is null without a suite', () => {
    expect(runSuite({})).toBeNull();
    expect(runSuite(null)).toBeNull();
    expect(runSuite({ suite: '   ' })).toBeNull();
    expect(runSuite({ suite: 42 })).toBeNull();
  });
});

describe('runHeadCommit', () => {
  test('takes the pull request head commit over the merge commit CI built', () => {
    expect(runHeadCommit({ scm: { commit: MERGE, headSha: HEAD.toUpperCase() } })).toBe(HEAD);
  });

  test('takes the commit when there is no head commit, or it is not a SHA', () => {
    expect(runHeadCommit({ scm: { commit: MERGE } })).toBe(MERGE);
    expect(runHeadCommit({ scm: { commit: MERGE, headSha: 'main' } })).toBe(MERGE);
    expect(runHeadCommit({ scm: { commit: MERGE, headSha: `${HEAD}0` } })).toBe(MERGE);
  });

  test('accepts a SHA-256 head commit', () => {
    const sha256 = 'c'.repeat(64);
    expect(runHeadCommit({ scm: { commit: MERGE, headSha: sha256 } })).toBe(sha256);
  });

  test('is null with neither', () => {
    expect(runHeadCommit({ scm: {} })).toBeNull();
    expect(runHeadCommit({})).toBeNull();
    expect(runHeadCommit(null)).toBeNull();
  });
});

describe('withSuite', () => {
  test('adds the suite to a name', () => {
    expect(withSuite('piwi/tests', 'smoke')).toBe('piwi/tests / smoke');
    expect(withSuite('piwi/tests', null)).toBe('piwi/tests');
  });
});

describe('the comment of a run', () => {
  test('names its suite, environment, tags, commit and CI attempt', () => {
    const body = buildPrComment(
      summary({
        suite: 'smoke',
        environment: 'staging',
        runTags: ['nightly'],
        commit: HEAD,
        ciBuildUrl: 'https://ci.example.com/runs/7',
        ciAttempt: 2,
      }),
      prCommentMarker(1, 'smoke'),
    );
    expect(body.startsWith('<!-- piwi-dashboard:run-summary project=1 suite=smoke -->')).toBe(true);
    expect(body).toContain('Piwi — checkout · smoke');
    expect(body).toContain('Environment `staging` · `nightly`');
    expect(body).toContain('Commit `aaaaaaa` · [CI run](https://ci.example.com/runs/7) (attempt 2)');
  });

  test('leaves out a first attempt', () => {
    const body = buildPrComment(summary({ ciBuildUrl: 'https://ci.example.com/runs/7', ciAttempt: 1 }));
    expect(body).toContain('[CI run](https://ci.example.com/runs/7)');
    expect(body).not.toContain('attempt');
  });

  test('counts skipped tests and tests that did not run', () => {
    const body = buildPrComment(summary({ passedTests: 110, skippedTests: 6, didNotRunTests: 4 }));
    expect(body).toContain('**6** skipped');
    expect(body).toContain('**4** did not run');
  });
});

describe('a job that failed before its tests', () => {
  const declared = summary({
    status: 'failed',
    totalTests: 0,
    passedTests: 0,
    declaredReason: 'The build failed',
  });

  test('fails the run', () => {
    expect(isFailingRun(declared)).toBe(true);
  });

  test('says so in the comment, with its reason', () => {
    const body = buildPrComment(declared);
    expect(body).toContain('The job failed before the tests');
    expect(body).toContain('> The build failed');
    expect(body).not.toContain('No failures');
  });

  test('fails the commit status without calling it a failed run', () => {
    const status = buildCommitStatus(declared, 'piwi/tests');
    expect(status.state).toBe('failure');
    expect(status.description).toBe('Failed before the tests: The build failed');
  });
});

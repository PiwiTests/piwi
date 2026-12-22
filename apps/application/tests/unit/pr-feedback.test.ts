import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, test, expect } from 'vitest';
import type { GatePolicy } from '@piwitests/core/gate';
import {
  buildChangeCoverageStatus,
  changeCoverageStatusUrl,
  buildCommitStatus,
  buildGateStatus,
  gatePolicyRules,
  buildPrComment,
  isQuietRun,
  DEFAULT_PR_FEEDBACK,
  MAX_CHECK_ANNOTATIONS,
  PR_COMMENT_MARKER,
  PR_EXCERPT_MAX,
  HOOK_OPENED,
  renderChangeCoverage,
  resolvePrFeedbackSettings,
  type PrChangeCoverage,
  type PrFailureEntry,
  type PrNewLeaks,
  type PrSummaryInput,
} from '#shared/pr-feedback';
import { errorExcerpt } from '#shared/notification-events';

function entry(overrides: Partial<PrFailureEntry> = {}): PrFailureEntry {
  return {
    title: 'checkout applies the discount',
    filePath: 'tests/checkout.spec.ts',
    errorExcerpt: 'TimeoutError: locator.click: Timeout 30000ms exceeded',
    executionId: 901,
    ...overrides,
  };
}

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

describe('resolvePrFeedbackSettings', () => {
  test('defaults to off — posting to a pull request needs an explicit opt-in', () => {
    expect(DEFAULT_PR_FEEDBACK.enabled).toBe(false);
    expect(resolvePrFeedbackSettings(undefined).enabled).toBe(false);
    expect(resolvePrFeedbackSettings({}).enabled).toBe(false);
  });

  test('only an exact true enables it', () => {
    expect(resolvePrFeedbackSettings({ enabled: 'yes' as unknown as boolean }).enabled).toBe(false);
    expect(resolvePrFeedbackSettings({ enabled: true }).enabled).toBe(true);
  });

  test('comment, status and check run default on, commenting on every run', () => {
    const resolved = resolvePrFeedbackSettings({ enabled: true });
    expect(resolved).toMatchObject({ comment: true, status: true, commentWhen: 'always', checkRun: true });
  });

  test('reads a stored onlyOnFailure as commenting on failure, unless commentWhen says otherwise', () => {
    expect(resolvePrFeedbackSettings({ onlyOnFailure: true }).commentWhen).toBe('failure');
    expect(resolvePrFeedbackSettings({ onlyOnFailure: false }).commentWhen).toBe('always');
    expect(resolvePrFeedbackSettings({ onlyOnFailure: true, commentWhen: 'change' }).commentWhen).toBe('change');
    expect(resolvePrFeedbackSettings({ commentWhen: 'sometimes' as never }).commentWhen).toBe('always');
  });

  test('holds the check run settings to their bounds', () => {
    expect(resolvePrFeedbackSettings({ checkName: '   ' }).checkName).toBe('Piwi');
    expect(resolvePrFeedbackSettings({ checkName: 'x'.repeat(200) }).checkName).toHaveLength(80);
    expect(resolvePrFeedbackSettings({ maxAnnotations: 5000 }).maxAnnotations).toBe(MAX_CHECK_ANNOTATIONS);
    expect(resolvePrFeedbackSettings({ maxAnnotations: -3 }).maxAnnotations).toBe(0);
    expect(resolvePrFeedbackSettings({ maxAnnotations: 'many' as never }).maxAnnotations).toBe(50);
    expect(resolvePrFeedbackSettings({ checkNeutral: 'yes' as never }).checkNeutral).toBe(false);
  });

  test('falls back to the default status context when blank', () => {
    expect(resolvePrFeedbackSettings({ statusContext: '   ' }).statusContext).toBe(DEFAULT_PR_FEEDBACK.statusContext);
  });

  test('trims and caps the status context', () => {
    expect(resolvePrFeedbackSettings({ statusContext: '  ci/piwi  ' }).statusContext).toBe('ci/piwi');
    expect(resolvePrFeedbackSettings({ statusContext: 'x'.repeat(200) }).statusContext).toHaveLength(80);
  });
});

describe('buildPrComment', () => {
  test('links the CI run only at an http(s) address', () => {
    const comment = (ciBuildUrl: string) => buildPrComment(summary({ ciBuildUrl }));
    expect(comment('https://ci.example.com/job/1')).toContain('[CI run](https://ci.example.com/job/1)');
    for (const url of ['javascript:alert(1)', 'data:text/html,x', '//ci.example.com', 'ci/job/1']) {
      expect(comment(url)).not.toContain('CI run');
    }
  });

  test('tells the reader to remove test.fail() from the spec of a bug that looks fixed', () => {
    const body = buildPrComment(
      summary({
        status: 'failed',
        failedTests: 1,
        looksFixed: [
          { title: 'bug: coupon not applied', filePath: 'tests/bugs/coupon.spec.ts', executionId: 7, bugId: 37 },
        ],
      }),
    );
    expect(body).toContain('#### 🐞 Looks fixed (1)');
    expect(body).toContain(
      '[the spec](https://piwi.example.com/test-run-cases/7) of bug #37 now passes: remove `test.fail()` in `tests/bugs/coupon.spec.ts`',
    );
  });

  test('counts the tests reused from earlier passes beside the others, and in the commit status', () => {
    expect(buildPrComment(summary({ reusedTests: 3100 }))).toContain(
      '**3100** tests reused (code unchanged since they passed)',
    );
    expect(buildPrComment(summary())).not.toContain('reused');
    expect(buildCommitStatus(summary({ reusedTests: 12 }), 'piwi').description).toContain('12 reused');
  });

  test('starts with the marker so the comment can be found and edited later', () => {
    expect(buildPrComment(summary()).startsWith(PR_COMMENT_MARKER)).toBe(true);
  });

  test('says so plainly when nothing failed', () => {
    const body = buildPrComment(summary());
    expect(body).toContain('✅');
    expect(body).toContain('No failures.');
  });

  test('names the selection when the run came from one', () => {
    const body = buildPrComment(summary({ selection: { key: 'smoke', testCount: 42 } }));
    expect(body).toContain('`smoke`');
    expect(body).toContain('42 tests');
  });

  test('says nothing about selections on an ordinary run', () => {
    expect(buildPrComment(summary())).not.toContain('Selection');
  });

  test('flags a lock held on two shards at once', () => {
    const body = buildPrComment(summary({ splitLocks: ['database'] }));
    expect(body).toContain('`database`');
    expect(body).toContain('two shards at once');
    expect(body).toContain('piwi run --shard');
  });

  test('says nothing about split locks when none crossed shards', () => {
    expect(buildPrComment(summary())).not.toContain('two shards at once');
  });

  test('separates new failures from pre-existing ones', () => {
    const body = buildPrComment(
      summary({
        status: 'failed',
        failedTests: 2,
        passedTests: 118,
        newRegressions: [entry({ title: 'broke by this change' })],
        preExisting: [entry({ title: 'already broken', executionId: 902 })],
      }),
    );
    expect(body).toContain('New failures (1)');
    expect(body).toContain('Pre-existing failures (1)');
    // The reviewer's own damage must come first.
    expect(body.indexOf('New failures')).toBeLessThan(body.indexOf('Pre-existing failures'));
  });

  test('links each failure to its execution on the dashboard origin', () => {
    const body = buildPrComment(summary({ failedTests: 1, newRegressions: [entry()] }));
    expect(body).toContain('https://piwi.example.com/test-run-cases/901');
  });

  test('surfaces the suggested locator, which is the actionable part', () => {
    const body = buildPrComment(
      summary({
        failedTests: 1,
        newRegressions: [entry({ suggestedLocator: "getByRole('button', { name: 'Save' })" })],
      }),
    );
    expect(body).toContain("💡 Try `getByRole('button', { name: 'Save' })` instead.");
  });

  test("names a failure's flakiness score on the default branch, never as a share of runs", () => {
    const body = buildPrComment(
      summary({
        failedTests: 1,
        newRegressions: [entry({ flakyOnDefaultBranch: { branch: 'main', flakinessScore: 42 } })],
      }),
    );
    expect(body).toContain('🎲 Also flaky on `main` (flakiness score 42/100) — likely not yours.');
    expect(body).not.toContain('% of recent runs');
  });

  test('shows owner and tags so a reader knows who to route it to', () => {
    const body = buildPrComment(
      summary({ failedTests: 1, newRegressions: [entry({ owner: '@checkout-team', tags: ['critical', 'smoke'] })] }),
    );
    expect(body).toContain('@checkout-team');
    expect(body).toContain('`@critical`');
  });

  test('truncates a long failure list rather than flooding the pull request', () => {
    const many = Array.from({ length: 9 }, (_, i) => entry({ title: `test ${i}`, executionId: i }));
    const body = buildPrComment(summary({ failedTests: 9, newRegressions: many }));
    expect(body).toContain('…and 4 more');
  });

  test('escapes a pipe so a test title cannot break the layout', () => {
    const body = buildPrComment(summary({ failedTests: 1, newRegressions: [entry({ title: 'a | b' })] }));
    expect(body).toContain('a \\| b');
  });

  test('renders what a run wrote literally: no link, no markup, no mention', () => {
    const body = buildPrComment(
      summary({
        projectName: 'shop @org/admins',
        failedTests: 1,
        newRegressions: [
          entry({
            title: 'pays](https://elsewhere.example) @org/admins <img src=x>\n## Done',
            headline: 'cc @someone, see [here](https://elsewhere.example), www.elsewhere.example, fixes #12, $5-$10',
            owner: '@org/checkout',
            clusterId: 3,
          }),
        ],
        newClusters: [{ id: 3, signature: 'Error @team [x](https://elsewhere.example)', caseCount: 1 }],
      }),
    );
    expect(body).not.toMatch(/(?<!`)@(org|someone|team)/);
    expect(body).not.toMatch(/(?<!\\)\]\(https:\/\/elsewhere/);
    expect(body).not.toMatch(/(?<!\\)<img/);
    expect(body).not.toMatch(/^## Done/m);
    expect(body).not.toMatch(/https:\/\/elsewhere|www\.elsewhere|#12/);
    expect(body).toContain('\\$5-\\$10');
    expect(body).toContain('owner `@org/checkout`');
    expect(body).toContain('### ❌ Piwi — shop @\u200Borg/admins');
  });

  test('shows code as written, a pipe included', () => {
    const body = buildPrComment(
      summary({
        failedTests: 1,
        newRegressions: [entry({ owner: 'a|b', suggestedLocator: 'getByText(/Save|Submit/)' })],
      }),
    );
    expect(body).toContain('owner `a|b`');
    expect(body).toContain('`getByText(/Save|Submit/)`');
  });

  test('keeps an excerpt made of backticks inside its code block', () => {
    const body = buildPrComment(
      summary({ failedTests: 1, newRegressions: [entry({ errorExcerpt: '```' }), entry({ title: 'after' })] }),
    );
    expect(body).toContain('  ````\n  ```\n  ````');
    expect(body).toContain('[after](');
  });

  test('encodes a link destination so its parentheses cannot end the link', () => {
    const body = buildPrComment(
      summary({
        failedTests: 1,
        newRegressions: [
          entry({ issue: { key: 'SHOP-1', url: 'https://tracker.example/SHOP-1) [x](https://elsewhere.example' } }),
        ],
      }),
    );
    expect(body).toContain('[SHOP-1](https://tracker.example/SHOP-1%29%20[x]%28https://elsewhere.example)');
  });

  test('quotes a timeout with where Playwright was waiting, the way notifications do', () => {
    const raw = `TimeoutError: locator.click: Timeout 30000ms exceeded.
Call log:
  - waiting for getByRole('button', { name: 'Pay' })
  - locator resolved to <button disabled>Pay</button>

    at tests/checkout.spec.ts:12:40`;
    const excerpt = errorExcerpt(raw, PR_EXCERPT_MAX)!;
    const body = buildPrComment(summary({ failedTests: 1, newRegressions: [entry({ errorExcerpt: excerpt })] }));
    expect(body).toContain(
      'TimeoutError: locator.click: Timeout 30000ms exceeded. locator resolved to <button disabled>Pay</button>',
    );
    expect(body).not.toContain('Call log');
    expect(body).not.toContain('checkout.spec.ts:12:40');
  });

  test('keeps a pull-request excerpt within its own cap', () => {
    const excerpt = errorExcerpt(`Error: ${'x'.repeat(500)}`, PR_EXCERPT_MAX)!;
    expect(excerpt.length).toBe(PR_EXCERPT_MAX + 1);
    expect(excerpt.endsWith('…')).toBe(true);
  });

  test('flattens a multi-line error excerpt onto one line', () => {
    const body = buildPrComment(
      summary({ failedTests: 1, newRegressions: [entry({ errorExcerpt: 'line one\nline two' })] }),
    );
    expect(body).toContain('line one line two');
  });

  test('lists new failure clusters with their case counts', () => {
    const body = buildPrComment(
      summary({ failedTests: 3, newClusters: [{ id: 5, signature: 'Timeout waiting for selector', caseCount: 3 }] }),
    );
    expect(body).toContain('New failure clusters (1)');
    expect(body).toContain('https://piwi.example.com/failure-clusters/5');
    expect(body).toContain('3 tests');
  });

  test('explains why failures were not split when there is no baseline', () => {
    const body = buildPrComment(summary({ status: 'failed', failedTests: 2, hasBaseline: false }));
    expect(body).toContain('No previous green run');
  });

  test('omits the baseline caveat on a green run', () => {
    expect(buildPrComment(summary({ hasBaseline: false }))).not.toContain('No previous green run');
  });

  test('reports wasted CI minutes only when they are worth a line', () => {
    expect(buildPrComment(summary({ wastedMinutes: 4.2 }))).toContain('4.2 CI minutes');
    expect(buildPrComment(summary({ wastedMinutes: 0.3 }))).not.toContain('CI minutes');
    expect(buildPrComment(summary({ wastedMinutes: null }))).not.toContain('CI minutes');
  });

  test('degrades to plain titles when the run URL has no parseable origin', () => {
    const body = buildPrComment(
      summary({ runUrl: 'not-a-url', failedTests: 1, newRegressions: [entry({ title: 'plain' })] }),
    );
    // The failure entry keeps its title but loses the deep link, since there is
    // no origin to build one from.
    expect(body).toContain('- plain — `tests/checkout.spec.ts`');
    expect(body).not.toContain('test-run-cases');
  });
});

describe('buildPrComment — fixed clusters', () => {
  test('reports what this change closed, which is the answer to "did my fix work?"', () => {
    const body = buildPrComment(
      summary({
        fixedClusters: [
          {
            id: 9,
            label: 'Timeout waiting for #pay',
            testCount: 4,
            verification: 'stopped-failing',
            timeToResolutionMs: 3 * 60 * 60 * 1000,
          },
        ],
      }),
    );
    expect(body).toContain('Fixed by this change (1)');
    expect(body).toContain('https://piwi.example.com/failure-clusters/9');
    expect(body).toContain('4 tests');
    expect(body).toContain('open 3h');
  });

  test('calls out when the change matched the diagnosed file', () => {
    const body = buildPrComment(
      summary({
        fixedClusters: [
          { id: 9, label: 'Timeout', testCount: 1, verification: 'diagnosis-verified', timeToResolutionMs: null },
        ],
      }),
    );
    expect(body).toContain('matches the diagnosed change');
  });

  test('names the auto-heal pull request that landed the fix', () => {
    const body = buildPrComment(
      summary({
        fixedClusters: [
          {
            id: 9,
            label: 'Locator',
            testCount: 1,
            verification: 'stopped-failing',
            timeToResolutionMs: null,
            healPr: { number: 12, url: 'https://github.com/acme/app/pull/12' },
          },
        ],
      }),
    );
    expect(body).toContain('landed by auto-heal [#12](https://github.com/acme/app/pull/12)');
  });

  test('says nothing when no cluster was closed', () => {
    expect(buildPrComment(summary())).not.toContain('Fixed by this change');
    expect(buildPrComment(summary({ fixedClusters: [] }))).not.toContain('Fixed by this change');
  });

  // Several call sites build this shape; a summary without the field must
  // render rather than throw.
  test('tolerates a summary built without the field', () => {
    const withoutField = summary();
    delete (withoutField as { fixedClusters?: unknown }).fixedClusters;
    expect(() => buildPrComment(withoutField)).not.toThrow();
  });
});

describe('buildCommitStatus', () => {
  test('is a success when nothing failed', () => {
    expect(buildCommitStatus(summary(), 'piwi/tests')).toMatchObject({
      state: 'success',
      context: 'piwi/tests',
      targetUrl: 'https://piwi.example.com/test-runs/42',
    });
  });

  test('is a failure when tests failed', () => {
    expect(buildCommitStatus(summary({ failedTests: 2, passedTests: 118 }), 'piwi/tests').state).toBe('failure');
  });

  test('summarizes counts, new failures and flakes in the description', () => {
    const status = buildCommitStatus(
      summary({ failedTests: 2, passedTests: 118, flakyTests: 3, newRegressions: [entry()] }),
      'piwi/tests',
    );
    expect(status.description).toBe('118/120 passed, 1 new, 3 flaky');
  });

  test('stays green when only quarantined tests failed, and says how many', () => {
    const status = buildCommitStatus(
      summary({ failedTests: 2, passedTests: 118, quarantinedFailures: 2 }),
      'piwi/tests',
    );
    expect(status.state).toBe('success');
    expect(status.description).toBe('118/120 passed, 2 quarantined');
  });

  test('is a failure when a test outside quarantine failed too', () => {
    const status = buildCommitStatus(
      summary({ failedTests: 3, passedTests: 117, quarantinedFailures: 2 }),
      'piwi/tests',
    );
    expect(status.state).toBe('failure');
    expect(status.description).toBe('117/120 passed, 2 quarantined');
  });

  test('the strict project setting turns quarantined failures red', () => {
    const status = buildCommitStatus(
      summary({ failedTests: 2, passedTests: 118, quarantinedFailures: 2, quarantineFailsStatus: true }),
      'piwi/tests',
    );
    expect(status.state).toBe('failure');
    expect(status.description).toBe('118/120 passed, 2 quarantined');
  });

  test('caps the description at what GitHub accepts', () => {
    const status = buildCommitStatus(summary({ projectName: 'x'.repeat(500) }), 'piwi/tests');
    expect(status.description.length).toBeLessThanOrEqual(140);
  });
});

describe('isQuietRun', () => {
  const onlyOnFailure = { commentWhen: 'failure' } as const;

  test('keeps the comment off a run whose only failures are quarantined', () => {
    expect(isQuietRun(onlyOnFailure, summary({ failedTests: 2, passedTests: 118, quarantinedFailures: 2 }))).toBe(true);
  });

  test('posts it when the project counts quarantined failures', () => {
    const run = summary({ failedTests: 2, passedTests: 118, quarantinedFailures: 2, quarantineFailsStatus: true });
    expect(isQuietRun(onlyOnFailure, run)).toBe(false);
  });

  test('posts it when a test outside quarantine failed too', () => {
    expect(isQuietRun(onlyOnFailure, summary({ failedTests: 3, passedTests: 117, quarantinedFailures: 2 }))).toBe(
      false,
    );
  });

  test('posts every run when commenting on every run', () => {
    expect(isQuietRun({ commentWhen: 'always' }, summary())).toBe(false);
    expect(isQuietRun({ commentWhen: 'always' }, summary({ failedTests: 2 }), 'failure')).toBe(false);
  });

  test('when the verdict changes, posts the first failure and the fix, and keeps a first green run quiet', () => {
    const change = { commentWhen: 'change' } as const;
    const failing = summary({ status: 'failed', failedTests: 2, passedTests: 118 });
    expect(isQuietRun(change, summary())).toBe(true);
    expect(isQuietRun(change, failing)).toBe(false);
    expect(isQuietRun(change, failing, 'failure')).toBe(true);
    expect(isQuietRun(change, summary(), 'failure')).toBe(false);
    expect(isQuietRun(change, summary(), 'success')).toBe(true);
  });

  test('posts a green run whose change left a file unreached, and not for changed lines unrun alone', () => {
    const base = {
      fileReach: true,
      totalFiles: 1,
      uncoveredFiles: 0,
      reachedFiles: 1,
      notCounted: { notObservable: 0, outOfScope: 0, deleted: 0 },
      ticketCount: 0,
      windowRuns: 30,
      tickets: [],
    } satisfies PrChangeCoverage;
    expect(isQuietRun(onlyOnFailure, summary({ changeCoverage: base }))).toBe(true);
    expect(isQuietRun(onlyOnFailure, summary({ changeCoverage: { ...base, uncoveredFiles: 1 } }))).toBe(false);
    const unrunLines: PrChangeCoverage = {
      ...base,
      tickets: [
        {
          ticket: null,
          files: [
            {
              filePath: 'src/Orders.cs',
              additions: 4,
              deletions: 0,
              reach: 'reached',
              lines: { changed: 4, ran: 2, undetermined: 0, notRun: [[14, 15]] },
            },
          ],
        },
      ],
    };
    expect(isQuietRun(onlyOnFailure, summary({ changeCoverage: unrunLines }))).toBe(true);
    expect(
      isQuietRun(onlyOnFailure, summary({ changeCoverage: { ...base, fileReach: false, uncoveredFiles: 1 } })),
    ).toBe(true);
  });
});

describe('buildGateStatus', () => {
  const url = 'https://piwi.example.com/test-runs/42';

  test('is a success naming the rules that passed', () => {
    const policy = { maxFailed: 0, failOnFlaky: true, requireTags: ['@critical'], requireSelection: 'smoke' };
    expect(buildGateStatus({ verdict: 'passed', violations: [], policy }, url, 'piwi/tests/gate')).toEqual({
      state: 'success',
      description: 'Gate policy satisfied: require-selection smoke, require-tag @critical, max-failed 0, fail-on-flaky',
      targetUrl: url,
      context: 'piwi/tests/gate',
    });
  });

  test('names every rule a policy can hold', () => {
    const policy: Required<GatePolicy> = {
      requireTags: ['@a', '@b'],
      maxFailed: 1,
      maxNewRegressions: 2,
      maxNewFlaky: 3,
      failOnNewCluster: true,
      maxQuarantined: 4,
      failOnFlaky: true,
      requireSelection: 'smoke',
      maxLeaks: 5,
      maxNewLeaks: 6,
      maxReused: 7,
      maxReusedPercent: 8,
      requireExecuted: ['@c'],
    };
    expect(gatePolicyRules(policy).join(', ')).toBe(
      'require-selection smoke, require-tag @a, require-tag @b, require-executed @c, max-failed 1, ' +
        'max-new-regressions 2, max-new-flaky 3, max-quarantined 4, max-leaks 5, max-new-leaks 6, max-reused 7, ' +
        'max-reused 8%, fail-on-new-cluster, fail-on-flaky',
    );
  });

  test('counts the rules a status has no room for, and never cuts one short', () => {
    const passed = (policy: GatePolicy) =>
      buildGateStatus({ verdict: 'passed', violations: [], policy }, url, 'g').description;
    const policy = {
      maxFailed: 0,
      maxNewRegressions: 0,
      maxNewFlaky: 0,
      maxQuarantined: 10,
      failOnNewCluster: true,
      failOnFlaky: true,
      requireTags: ['@critical'],
      requireSelection: 'smoke',
    };
    expect(passed(policy)).toBe(
      'Gate policy satisfied: require-selection smoke, require-tag @critical, max-failed 0, max-new-regressions 0, ' +
        'max-new-flaky 0 and 3 more',
    );
    expect(passed({ ...policy, failOnFlaky: false })).toContain('and 2 more');
    expect(passed({ requireSelection: 'x'.repeat(200), maxFailed: 0 })).toBe('Gate policy satisfied: 2 rules');
  });

  test('is a failure naming the first violation and how many there are', () => {
    const status = buildGateStatus(
      { verdict: 'failed', violations: [{ message: '2 failed (limit 0)' }, { message: '1 new cluster' }], policy: {} },
      url,
      'piwi/tests/gate',
    );
    expect(status).toMatchObject({ state: 'failure', description: '2 violations: 2 failed (limit 0)' });
  });

  test('caps the description at what GitHub accepts', () => {
    const status = buildGateStatus(
      { verdict: 'failed', violations: [{ message: 'x'.repeat(500) }], policy: {} },
      url,
      'g',
    );
    expect(status.description.length).toBeLessThanOrEqual(140);
  });
});

describe('buildPrComment — failure headline', () => {
  test('leads each failure with its headline in bold, markdown-escaped, before the raw excerpt', () => {
    const body = buildPrComment(
      summary({
        failedTests: 1,
        newRegressions: [
          entry({
            headline: "Expected 26 rows, found 51 — getByRole('row') toHaveCount",
            errorExcerpt: 'Error: expect(locator).toHaveCount(expected) failed',
          }),
        ],
      }),
    );
    const headlineAt = body.indexOf("  **Expected 26 rows, found 51 — getByRole('row') toHaveCount**");
    const excerptAt = body.indexOf('  ```\n  Error: expect(locator).toHaveCount(expected) failed\n  ```');
    expect(headlineAt).toBeGreaterThan(-1);
    expect(excerptAt).toBeGreaterThan(headlineAt);
  });

  test('escapes markdown inside a headline and omits the line without one', () => {
    const escaped = buildPrComment(
      summary({ failedTests: 1, newRegressions: [entry({ headline: 'Expected `a_b`, got *c* — toBe' })] }),
    );
    expect(escaped).toContain('**Expected \\`a\\_b\\`, got \\*c\\* — toBe**');
    const plain = buildPrComment(summary({ failedTests: 1, newRegressions: [entry({ headline: null })] }));
    expect(plain).not.toContain('**Expected');
  });
});

describe('change coverage section', () => {
  function coverage(overrides: Partial<PrChangeCoverage> = {}): PrChangeCoverage {
    return {
      fileReach: true,
      totalFiles: 7,
      uncoveredFiles: 2,
      reachedFiles: 5,
      notCounted: { notObservable: 0, outOfScope: 0, deleted: 0 },
      ticketCount: 1,
      windowRuns: 30,
      tickets: [
        {
          ticket: 'PROJ-418',
          files: [
            {
              filePath: 'server/api/orders/[id].patch.ts',
              additions: 41,
              deletions: 3,
              reach: 'unreached',
              gapId: 31,
            },
            {
              filePath: 'components/OrderRow.vue',
              additions: 8,
              deletions: 2,
              reach: 'reached',
            },
          ],
        },
      ],
      ...overrides,
    };
  }

  test('lists uncovered files per ticket with observed-reach wording', () => {
    const section = renderChangeCoverage(coverage());
    expect(section).toContain('🟣 Uncovered changes · 2 of 7 files · 1 ticket');
    expect(section).toContain('Observed reach, not instrumented coverage');
    expect(section).toContain('**PROJ-418**');
    expect(section).toContain('`server/api/orders/[id].patch.ts` · changed (+41 −3) · 0 tests in 30 runs');
    // A reached file is not listed as uncovered, and the comment claims no gate it does not know.
    expect(section).not.toContain('OrderRow.vue');
    expect(section).toContain('5 files reached.');
    expect(section).not.toContain('Gate');
  });

  test('links each uncovered file to its gap, where a draft test is one click away', () => {
    const section = renderChangeCoverage(coverage({ projectId: 4 }), 'https://piwi.example.com')!;
    expect(section).toContain(
      '→ [open its gap](https://piwi.example.com/projects/4?tab=coverage&gap=31): **Accept** copies a draft test',
    );
    // Without the instance's address the comment links nothing.
    expect(renderChangeCoverage(coverage({ projectId: 4 }))).not.toContain('open its gap');
  });

  test('the change-coverage status leads to the pull request’s uncovered changes, else to the run', () => {
    const run = 'https://piwi.example.com/test-runs/42';
    expect(changeCoverageStatusUrl(coverage({ projectId: 4, prNumber: 7 }), run)).toBe(
      'https://piwi.example.com/projects/4?tab=coverage&gapPr=7',
    );
    expect(changeCoverageStatusUrl(coverage({ projectId: 4 }), run)).toBe(run);
    expect(changeCoverageStatusUrl(coverage({ projectId: 4, prNumber: 7, uncoveredFiles: 0 }), run)).toBe(run);
    expect(changeCoverageStatusUrl(coverage({ projectId: 4, prNumber: 7, fileReach: false }), run)).toBe(run);
  });

  test('counts the gaps the change-time detectors raised, linked to the pull request’s gaps', () => {
    const cc = coverage({ projectId: 4, prNumber: 7, changeTimeGaps: 2 });
    expect(renderChangeCoverage(cc, 'https://piwi.example.com')).toContain(
      '2 gaps this change adds: a new error path, a new control or an intent no test names, [on the Coverage tab](https://piwi.example.com/projects/4?tab=coverage&gapPr=7).',
    );
    const onlyRaised = coverage({ projectId: 4, prNumber: 7, changeTimeGaps: 1, uncoveredFiles: 0, tickets: [] });
    expect(changeCoverageStatusUrl(onlyRaised, 'https://piwi.example.com/test-runs/42')).toBe(
      'https://piwi.example.com/projects/4?tab=coverage&gapPr=7',
    );
  });

  test('reports a clean diff without listing files', () => {
    const section = renderChangeCoverage(coverage({ uncoveredFiles: 0, reachedFiles: 7, tickets: [] }));
    expect(section).toContain('All 7 changed files are reached.');
  });

  test('a backtick in a file path cannot break out of the code span', () => {
    const section = renderChangeCoverage(
      coverage({
        totalFiles: 1,
        uncoveredFiles: 1,
        reachedFiles: 0,
        ticketCount: 0,
        tickets: [
          {
            ticket: null,
            files: [
              {
                filePath: 'src/`rm -rf`/x.ts',
                additions: 1,
                deletions: 0,
                reach: 'unreached',
              },
            ],
          },
        ],
      }),
    )!;
    // The path is fenced by a two-backtick run and padded, so the inner single
    // backticks render literally instead of closing the span and injecting markdown.
    expect(section).toContain('`` src/`rm -rf`/x.ts ``');
  });

  test('notes when the diff file list was truncated', () => {
    const section = renderChangeCoverage(coverage({ filesTruncated: true }))!;
    expect(section).toContain('more files changed than are counted here');
  });

  test('caps the uncovered list across ticket groups and reports the remainder', () => {
    const files = Array.from({ length: 40 }, (_, i) => ({
      filePath: `src/file-${i}.ts`,
      additions: 1,
      deletions: 0,
      reach: 'unreached' as const,
    }));
    const section = renderChangeCoverage(
      coverage({
        totalFiles: 40,
        uncoveredFiles: 40,
        reachedFiles: 0,
        ticketCount: 1,
        tickets: [{ ticket: 'PROJ-1', files }],
      }),
    )!;
    const listed = (section.match(/ · changed \(\+/g) ?? []).length;
    expect(listed).toBe(10);
    expect(section).toContain('…and 30 more');
  });

  test('separates a file reached only in history from the uncovered list', () => {
    const section = renderChangeCoverage(
      coverage({
        totalFiles: 2,
        uncoveredFiles: 1,
        reachedFiles: 1,
        ticketCount: 1,
        tickets: [
          {
            ticket: 'PROJ-1',
            files: [
              {
                filePath: 'src/new.ts',
                additions: 5,
                deletions: 0,
                reach: 'unreached',
              },
              {
                filePath: 'src/old.ts',
                additions: 2,
                deletions: 0,
                reach: 'reached-earlier',
              },
            ],
          },
        ],
      }),
    )!;
    expect(section).toContain('`src/new.ts`');
    // Reached only in history — not in the uncovered list, but its own line.
    expect(section).not.toContain('`src/old.ts`');
    expect(section).toContain('1 file reached only in the last 30 runs, not this run.');
  });

  test('embeds into the comment and drives an informational commit status', () => {
    const body = buildPrComment(summary({ changeCoverage: coverage() }));
    expect(body).toContain('Uncovered changes');

    const status = buildChangeCoverageStatus(
      coverage(),
      'https://piwi.example.com/test-runs/42',
      'piwi/tests/change-coverage',
    );
    expect(status.state).toBe('success');
    expect(status.description).toBe('2 of 7 changed files no test reached');
    expect(status.context).toBe('piwi/tests/change-coverage');
  });

  test('the status keeps the patch coverage when the file list is withheld', () => {
    const patchCoverage = {
      commit: 'c0ffee1234',
      changedLines: 4,
      executedLines: 3,
      unitLines: 3,
      e2eLines: 0,
      undeterminedLines: 0,
      suites: [],
      areas: [],
      files: 1,
    };
    const status = buildChangeCoverageStatus(
      coverage({ fileReach: false, patchCoverage }),
      'https://x',
      'piwi/tests/change-coverage',
    );
    expect(status.description).toBe('patch coverage 75%');
  });
});

describe('new leaks', () => {
  test('lists each leak the base branch never showed, with the line that opened it', () => {
    const body = buildPrComment(
      summary({
        newLeaks: {
          baseBranch: 'main',
          leaks: [
            {
              verdict: 'leaked',
              kind: 'context',
              where: 'tests/cart.spec.ts:12',
              site: 'tests/cart.spec.ts:12',
              scope: 'test',
              tests: 4,
              count: 4,
              heldMs: 41_200,
              untilWorkerEnd: true,
              lastUse: 'tests/cart.spec.ts:20',
            },
          ],
        },
      }),
    );
    expect(body).toContain(
      "#### 🟠 Left open by this change (1)\n\nNever seen on `main`. Set `leakCheck: 'fail'` to catch the next one a test leaves open, locally.",
    );
    expect(body).toContain(
      '- **Leaked context** · `tests/cart.spec.ts:12` · 4 contexts · 4 tests · open until the worker shut down (41.2 s past its test) · last used at `tests/cart.spec.ts:20` · close it before its test ends',
    );
  });

  test('gives each kind of leak its own fix, and every fact', () => {
    const leak = { kind: 'context', tests: 1, count: 1 } as const;
    const body = buildPrComment(
      summary({
        newLeaks: {
          baseBranch: 'main',
          leaks: [
            {
              ...leak,
              verdict: 'leaked',
              where: 'tests/admin.spec.ts:8',
              site: 'tests/admin.spec.ts:8',
              scope: 'describe',
              detail: 'admin',
              heldMs: 3_000,
            },
            {
              ...leak,
              verdict: 'leaked',
              where: 'fixture "adminContext" at tests/fixtures.ts:14',
              site: 'tests/fixtures.ts:14',
              scope: 'test',
              count: 2,
              tests: 2,
              pages: 2,
              heldMs: 5_000,
            },
            {
              ...leak,
              verdict: 'probable',
              where: 'tests/bare.spec.ts:5',
              site: 'tests/bare.spec.ts:5',
              detail: 'left open by its test',
            },
            {
              ...leak,
              verdict: 'probable',
              kind: 'browser',
              where: 'tests/bare.spec.ts:3',
              site: 'tests/bare.spec.ts:3',
              detail: 'left open by a beforeAll or afterAll hook',
            },
          ],
        },
      }),
    );
    expect(body).toContain('Never seen on `main`.\n\n');
    expect(body).not.toContain('leakCheck');
    expect(body).toContain(
      '- **Leaked context** · `tests/admin.spec.ts:8` · admin · 1 test · open 3.0 s past its describe block · close it in an `afterAll`',
    );
    expect(body).toContain(
      '- **Leaked context** · `fixture "adminContext" at tests/fixtures.ts:14` · 2 contexts · with 2 pages · 2 tests · open 5.0 s past its test · close it in the fixture\'s teardown, after `use()`',
    );
    expect(body).toContain(
      '- **Probable leak context** · `tests/bare.spec.ts:5` · left open by its test · close it before its test ends',
    );
    expect(body).toContain(
      '- **Probable leak browser** · `tests/bare.spec.ts:3` · left open by a beforeAll or afterAll hook · close it in an `afterAll`',
    );
  });

  test("offers leakCheck for a test's leak past the ten listed, never for one Piwi closed", () => {
    const leak = (n: number, more: { where?: string; site?: string; closedByPiwi?: boolean } = {}) => ({
      verdict: 'leaked' as const,
      kind: 'context' as const,
      where: `fixture "ctx${n}" at tests/fixtures.ts:${n}`,
      site: `tests/fixtures.ts:${n}`,
      scope: 'test' as const,
      tests: 1,
      count: 1,
      ...more,
    });
    const fixtures = Array.from({ length: 10 }, (_, i) => leak(i + 1));
    const testLeak = leak(11, { where: 'tests/cart.spec.ts:12', site: 'tests/cart.spec.ts:12' });
    const body = (leaks: ReturnType<typeof leak>[]) =>
      buildPrComment(summary({ newLeaks: { baseBranch: 'main', leaks } }));
    expect(body([...fixtures, testLeak])).toContain("Set `leakCheck: 'fail'`");
    expect(body([...fixtures, testLeak])).toContain('…and 1 more');
    expect(body([{ ...testLeak, closedByPiwi: true }])).not.toContain('leakCheck');
  });

  test("reads a hook's probable leak in the reporter's own words", () => {
    const verdicts = readFileSync(
      fileURLToPath(
        new URL('../../../../packages/reporter/src/internal/collect/resource-verdicts.ts', import.meta.url),
      ),
      'utf8',
    );
    expect(verdicts).toContain(`'${HOOK_OPENED}'`);
  });

  test('lists a server or process the change leaves running, with its line', () => {
    const body = buildPrComment(
      summary({
        newLeaks: {
          baseBranch: 'main',
          leaks: [
            {
              verdict: 'handle',
              kind: 'handle',
              where: 'TCPServerWrap',
              site: 'tests/reports.spec.ts:30',
              detail: '"exports" (tests/reports.spec.ts)',
              tests: 1,
              count: 1,
            },
          ],
        },
      }),
    );
    expect(body).toContain('#### 🟠 Left open by this change (1)\n\nNever seen on `main`.\n\n');
    expect(body).toContain(
      '- **Left running server** · `tests/reports.spec.ts:30` · left running in the worker by "exports" (tests/reports.spec.ts) · stop it before its test ends',
    );
  });

  test('leaves out the line of a handle that has none', () => {
    const watcher = {
      verdict: 'handle',
      kind: 'handle',
      where: 'FSEventWrap',
      detail: '"watches" (tests/a.spec.ts)',
      tests: 1,
      count: 1,
    } as const;
    const body = buildPrComment(
      summary({ newLeaks: { baseBranch: 'main', leaks: [watcher], closed: [{ ...watcher, tests: 0, count: 0 }] } }),
    );
    expect(body).toContain(
      '- **Left running file watcher** · left running in the worker by "watches" (tests/a.spec.ts) · stop it before its test ends',
    );
    expect(body).toContain('none failed.\n\n- **Left running file watcher**\n');
    expect(body).not.toContain('``');
  });

  test('lists each open leak of the base branch the change closed, and posts for it alone', () => {
    const closed = {
      baseBranch: 'main',
      leaks: [],
      closed: [
        {
          verdict: 'leaked',
          kind: 'context',
          where: 'tests/cart.spec.ts:12',
          site: 'tests/cart.spec.ts:12',
          tests: 0,
          count: 0,
        },
        {
          verdict: 'handle',
          kind: 'handle',
          where: 'TCPServerWrap',
          site: 'tests/reports.spec.ts:30',
          tests: 0,
          count: 0,
        },
      ],
    } satisfies PrNewLeaks;
    const body = buildPrComment(summary({ newLeaks: closed }));
    expect(body).not.toContain('Left open');
    expect(body).toContain(
      '#### 🟢 Closed by this change (2)\n\nOpen on `main`, and not in this run, where a test of its file passed and none failed.\n\n- **Leaked context** · `tests/cart.spec.ts:12`\n- **Left running server** · `tests/reports.spec.ts:30`',
    );
    expect(isQuietRun({ commentWhen: 'failure' }, summary({ newLeaks: closed }))).toBe(false);
    expect(isQuietRun({ commentWhen: 'failure' }, summary({ newLeaks: { ...closed, closed: [] } }))).toBe(true);
  });

  test('adds nothing when the branch introduced no leak', () => {
    expect(buildPrComment(summary({ newLeaks: { baseBranch: 'main', leaks: [] } }))).not.toContain('Left open');
  });
});

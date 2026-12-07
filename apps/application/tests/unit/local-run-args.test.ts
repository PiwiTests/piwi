import { describe, test, expect } from 'vitest';
import {
  buildBisectArgs,
  buildLocalRunPlan,
  buildReproduceArgs,
  canBisect,
  localRunNamedCases,
  localRunCopyOptions,
  localRunHoldRefusal,
  localRunHoldsFailures,
} from '../../app/utils/local-run-args';
import { desktopArgsAttended } from '../../app/utils/desktop-run-view';
import { buildRetryCommand } from '#shared/retry-command';
import { splitRerunArgs } from '@piwitests/core/rerun-args';

/** A test's full title as a local run greps it, each part written as a regular expression, its end anchored. */
function full(...parts: string[]): string {
  return `(^| )${parts.join('( @[^ ]+)* ')}( @[^ ]+)*($)`;
}

/** A test's full title as a local run greps it after its spec's file name. */
function inSpec(file: string, ...parts: string[]): string {
  return `${file}( @[^ ]+)* ${full(...parts).slice('(^| )'.length)}`;
}

const CASE = {
  filePath: 'tests/checkout.spec.ts',
  title: 'checkout completes',
  line: 42,
  projectName: 'chromium',
};

describe('buildLocalRunPlan', () => {
  test('returns no steps for no cases', () => {
    expect(buildLocalRunPlan([])).toEqual([]);
  });

  test('builds one file:line step per Playwright project', () => {
    const plan = buildLocalRunPlan([
      CASE,
      { ...CASE, filePath: 'tests/login.spec.ts', line: 7, projectName: 'firefox' },
    ]);
    expect(plan).toHaveLength(2);
    expect(plan[0]!.args).toEqual(['tests/checkout.spec.ts:42', '--project=chromium']);
    expect(plan[1]!.args).toEqual(['tests/login.spec.ts:7', '--project=firefox']);
    expect(plan[0]!.display).toBe('playwright test tests/checkout.spec.ts:42 --project=chromium');
  });

  test('omits --project when the case has none', () => {
    const plan = buildLocalRunPlan([{ ...CASE, projectName: null }]);
    expect(plan[0]!.args).toEqual(['tests/checkout.spec.ts:42']);
  });

  test('dedupes identical file:line specs and falls back to the file without a line', () => {
    const plan = buildLocalRunPlan([CASE, { ...CASE, title: 'other' }, { ...CASE, title: 'third', line: null }]);
    expect(plan[0]!.args).toEqual(['tests/checkout.spec.ts:42', 'tests/checkout.spec.ts', '--project=chromium']);
  });

  test('normalizes Windows separators to POSIX', () => {
    const plan = buildLocalRunPlan([{ ...CASE, filePath: 'tests\\checkout.spec.ts' }]);
    expect(plan[0]!.args[0]).toBe('tests/checkout.spec.ts:42');
  });

  test('grep mode escapes regex characters and joins titles', () => {
    const plan = buildLocalRunPlan(
      [
        { ...CASE, title: 'pays (visa)' },
        { ...CASE, title: 'refund $10' },
      ],
      { mode: 'grep' },
    );
    expect(plan[0]!.args).toEqual([
      `--grep=(${full('pays \\(visa\\)')}|${full('refund \\$10')})`,
      '--project=chromium',
    ]);
  });

  test('file mode dedupes file paths', () => {
    const plan = buildLocalRunPlan([CASE, { ...CASE, title: 'other', line: 60 }], { mode: 'file' });
    expect(plan[0]!.args).toEqual(['tests/checkout.spec.ts', '--project=chromium']);
  });

  test('appends run mode, trace and repeat-each flags, a repeat without retries', () => {
    const plan = buildLocalRunPlan([CASE], { runMode: 'headed', trace: true, repeatEach: 25 });
    expect(plan[0]!.args).toEqual([
      'tests/checkout.spec.ts:42',
      '--project=chromium',
      '--headed',
      '--trace=on',
      '--repeat-each=25',
      '--retries=0',
    ]);
  });

  test('a repeated run that stops at its first failing repetition ends at one failure', () => {
    expect(buildLocalRunPlan([CASE], { repeatEach: 20, stopAtFirstFailure: true })[0]!.args.slice(-3)).toEqual([
      '--repeat-each=20',
      '--retries=0',
      '--max-failures=1',
    ]);
    // A run that does not repeat runs every test, as it would without the option.
    expect(buildLocalRunPlan([CASE], { repeatEach: 1, stopAtFirstFailure: true })[0]!.args).not.toContain(
      '--max-failures=1',
    );
  });

  test('Hold failures holds only in a run a person attends, as the shell names it', () => {
    expect(localRunHoldsFailures({ holdFailures: true })).toBe(true);
    expect(localRunHoldsFailures({ holdFailures: true, repeatEach: 20, stopAtFirstFailure: true })).toBe(true);
    expect(localRunHoldRefusal({ holdFailures: true, repeatEach: 20 })).toBe(
      'A repeated run goes on past each failure, unless it stops at the first one.',
    );
    expect(localRunHoldsFailures({ holdFailures: true, repeatEach: 20 })).toBe(false);
    expect(localRunHoldRefusal({ runMode: 'ui', repeatEach: 20, stopAtFirstFailure: true })).toBe(
      'UI mode goes on past each failure.',
    );
    // The rule is the shell's own, read from the arguments the run starts with.
    for (const options of [
      { repeatEach: 20 },
      { repeatEach: 20, stopAtFirstFailure: true },
      { runMode: 'ui' as const },
      { repeatEach: 1, stopAtFirstFailure: true },
    ]) {
      const attended = desktopArgsAttended(buildLocalRunPlan([CASE], options)[0]!.args);
      expect(localRunHoldRefusal(options) === null, JSON.stringify(options)).toBe(attended);
    }
  });

  test('Hold failures adds no flag: the run channel carries it', () => {
    expect(buildLocalRunPlan([CASE], { holdFailures: true })[0]!.args).toEqual(buildLocalRunPlan([CASE])[0]!.args);
  });

  test('debug and ui run modes map to their flags', () => {
    expect(buildLocalRunPlan([CASE], { runMode: 'debug' })[0]!.args).toContain('--debug');
    expect(buildLocalRunPlan([CASE], { runMode: 'ui' })[0]!.args).toContain('--ui');
  });

  test('clamps repeat-each to 1–1000 and omits it at 1', () => {
    expect(buildLocalRunPlan([CASE], { repeatEach: 0 })[0]!.args).not.toContain('--repeat-each=0');
    expect(buildLocalRunPlan([CASE], { repeatEach: 1.9 })[0]!.args.join(' ')).not.toContain('--repeat-each');
    expect(buildLocalRunPlan([CASE], { repeatEach: 5000 })[0]!.args).toContain('--repeat-each=1000');
    expect(buildLocalRunPlan([CASE], { repeatEach: 3.7 })[0]!.args).toContain('--repeat-each=3');
  });

  test('display quotes arguments with spaces or regex metacharacters, args stay raw', () => {
    const plan = buildLocalRunPlan([{ ...CASE, title: 'pays (visa)' }], { mode: 'grep' });
    expect(plan[0]!.args[0]).toBe(`--grep=${full('pays \\(visa\\)')}`);
    expect(plan[0]!.display).toBe(`playwright test --grep="${full('pays \\(visa\\)')}" --project=chromium`);
  });
});

describe('the copies of a test a loop declares in several describe blocks', () => {
  test('by line, the line takes each copy’s full title once one shares it; by title, each its full title', () => {
    const copy = { ...CASE, title: 'pays', suitePath: ['Wallet'], sharedLine: true };
    const [byLine] = buildLocalRunPlan([copy], { mode: 'file-line' });
    expect(byLine!.args.slice(0, 2)).toEqual([
      `${CASE.filePath}:${CASE.line}`,
      `--grep=${inSpec('checkout\\.spec\\.ts', 'Wallet', 'pays')}`,
    ]);
    const [byTitle] = buildLocalRunPlan([copy], { mode: 'grep' });
    expect(byTitle!.args[0]).toBe(`--grep=${full('Wallet', 'pays')}`);
    const [alone] = buildLocalRunPlan([{ ...copy, sharedLine: false }], { mode: 'file-line' });
    expect(alone!.args.join(' ')).not.toContain('--grep');
  });
});

describe('buildReproduceArgs', () => {
  test('one file:line spec plus its project', () => {
    expect(buildReproduceArgs([CASE])).toEqual(['tests/checkout.spec.ts:42', '--project=chromium']);
  });

  test('drops the line when a case has none', () => {
    expect(buildReproduceArgs([{ ...CASE, line: null }])).toEqual(['tests/checkout.spec.ts', '--project=chromium']);
  });

  test('never splits into steps — all specs then one --project per distinct project', () => {
    const args = buildReproduceArgs([
      CASE,
      { ...CASE, filePath: 'tests/login.spec.ts', line: 7, projectName: 'firefox' },
    ]);
    expect(args).toEqual([
      'tests/checkout.spec.ts:42',
      'tests/login.spec.ts:7',
      '--project=chromium',
      '--project=firefox',
    ]);
  });

  test('dedupes identical specs', () => {
    expect(buildReproduceArgs([CASE, { ...CASE }])).toEqual(['tests/checkout.spec.ts:42', '--project=chromium']);
  });

  test('omits the project filter when no project is known', () => {
    expect(buildReproduceArgs([{ ...CASE, projectName: null }])).toEqual(['tests/checkout.spec.ts:42']);
  });
});

describe('a bisect with nothing to find its tests by', () => {
  const nameless = { filePath: '', title: '', line: 3, projectName: 'chromium' };

  test('has no arguments, rather than run every test at each step', () => {
    expect(buildBisectArgs([nameless, { ...nameless, filePath: '--ui' }])).toEqual([]);
    expect(canBisect([nameless])).toBe(false);
  });

  test('runs a Flake Lab arm, or finds its tests by title alone', () => {
    expect(canBisect([nameless], 12)).toBe(true);
    expect(buildBisectArgs([{ ...nameless, title: 'pays' }])).toEqual([`--grep=${full('pays')}`, '--project=chromium']);
  });
});

describe('buildBisectArgs', () => {
  test('finds the tests by file and title, so a line that moved between commits still matches', () => {
    expect(
      buildBisectArgs([
        { filePath: 'tests\\checkout.spec.ts', title: 'pays (card)', line: 42, projectName: 'chromium' },
        { filePath: 'tests/checkout.spec.ts', title: 'refunds', line: 60, projectName: 'firefox' },
      ]),
    ).toEqual([
      'tests/checkout.spec.ts',
      `--grep=(${inSpec('checkout\\.spec\\.ts', 'pays \\(card\\)')}|${inSpec('checkout\\.spec\\.ts', 'refunds')})`,
      '--project=chromium',
      '--project=firefox',
    ]);
  });

  test('never passes a path that would be read as an option', () => {
    expect(buildBisectArgs([{ filePath: '-u', title: 'u', line: null, projectName: null }])).toEqual([
      `--grep=${full('u')}`,
    ]);
  });
});

describe('a spec whose path holds a character a regular expression reads', () => {
  test('is passed as a pattern that names its own file', () => {
    const cases = [{ filePath: 'tests/[slug].spec.ts', title: 'shows a post', line: 3, projectName: 'chromium' }];
    expect(buildReproduceArgs(cases)).toEqual(['tests/[[]slug].spec.ts:3', '--project=chromium']);
    expect(buildBisectArgs([{ ...cases[0]!, filePath: 'tests/checkout (guest).spec.ts' }])[0]).toBe(
      'tests/checkout [(]guest[)].spec.ts',
    );
  });
});

describe('Copy as command', () => {
  test('the copied command runs what the local run runs, its spec written from a folder’s start', () => {
    const options = { runMode: 'headed' as const, trace: true, repeatEach: 25 };
    const copied = buildRetryCommand([CASE], { options: localRunCopyOptions(options) });
    // The shell anchors the local run's spec at the folder it runs in.
    const [spec, ...flags] = buildLocalRunPlan([CASE], options)[0]!.args;
    expect(splitRerunArgs(copied)).toEqual(['npx', 'playwright', 'test', `/${spec}`, ...flags]);
  });

  test('a run that stops at its first failing repetition copies its limit', () => {
    const options = { mode: 'grep' as const, repeatEach: 20, stopAtFirstFailure: true, trace: true };
    const copied = buildRetryCommand([CASE], { mode: 'grep', options: localRunCopyOptions(options) });
    expect(splitRerunArgs(copied)).toEqual([
      'npx',
      'playwright',
      'test',
      // The copy passes the pattern as the next argument, which Playwright reads the same.
      ...buildLocalRunPlan([CASE], options)[0]!.args.flatMap((arg) =>
        arg.startsWith('--grep=') ? ['--grep', arg.slice('--grep='.length)] : [arg],
      ),
    ]);
  });

  test('a debug run copies its flag, a plain one copies none', () => {
    expect(buildRetryCommand([CASE], { options: localRunCopyOptions({ runMode: 'debug' }) })).toContain(' --debug');
    expect(buildRetryCommand([CASE], { options: localRunCopyOptions({}) })).toBe(buildRetryCommand([CASE]));
  });
});

describe('a spec path that starts with a dash', () => {
  test('is left out, so Playwright never reads it as an option', () => {
    const plan = buildLocalRunPlan([CASE, { ...CASE, filePath: '--ui', line: 1 }, { ...CASE, filePath: '-x.spec.ts' }]);
    expect(plan.map((step) => step.args)).toEqual([['tests/checkout.spec.ts:42', '--project=chromium']]);
    expect(buildReproduceArgs([{ ...CASE, filePath: '--project=other', line: null }, CASE])).toEqual([
      'tests/checkout.spec.ts:42',
      '--project=chromium',
    ]);
  });

  test('drops a step left with no filter, rather than run its whole project', () => {
    const plan = buildLocalRunPlan([CASE, { ...CASE, filePath: '--headed', projectName: 'firefox' }], { mode: 'file' });
    expect(plan.map((step) => step.args)).toEqual([['tests/checkout.spec.ts', '--project=chromium']]);
    expect(buildLocalRunPlan([{ ...CASE, filePath: '--headed' }])).toEqual([]);
  });

  test('is still filtered by title in grep mode', () => {
    const [step] = buildLocalRunPlan([{ ...CASE, filePath: '--headed' }], { mode: 'grep' });
    expect(step!.args).toEqual([`--grep=${full('checkout completes')}`, '--project=chromium']);
  });

  test('leaves a reproduction with nothing to run', () => {
    expect(buildReproduceArgs([{ ...CASE, filePath: '-smoke.spec.ts' }])).toEqual([]);
  });
});

describe('a filter that would match every test', () => {
  test('an empty spec path is left out', () => {
    expect(buildLocalRunPlan([{ ...CASE, filePath: '' }])).toEqual([]);
    expect(buildLocalRunPlan([{ ...CASE, filePath: '' }, CASE], { mode: 'file' })[0]!.args).toEqual([
      'tests/checkout.spec.ts',
      '--project=chromium',
    ]);
  });

  test('an empty title is left out', () => {
    expect(buildLocalRunPlan([{ ...CASE, title: '' }], { mode: 'grep' })).toEqual([]);
  });
});

describe('a test with no spec path Playwright takes', () => {
  test('leaves a reproduction without its project', () => {
    expect(
      buildReproduceArgs([
        { ...CASE, projectName: 'p1' },
        { ...CASE, filePath: ':x', projectName: 'p2' },
      ]),
    ).toEqual(['tests/checkout.spec.ts:42', '--project=p1']);
  });

  test('a path that starts with `:` is left out of a local run, as the copied command leaves it out', () => {
    expect(buildLocalRunPlan([{ ...CASE, filePath: ':x' }])).toEqual([]);
  });

  test('a blank title selects nothing', () => {
    expect(buildLocalRunPlan([{ ...CASE, title: '   ' }], { mode: 'grep' })).toEqual([]);
    expect(buildBisectArgs([{ ...CASE, filePath: '', title: ' ' }])).toEqual([]);
  });
});

describe('the cases a local run names', () => {
  test('by file, those whose path Playwright takes; by title, those with a title', () => {
    const cases = [CASE, { ...CASE, filePath: '.' }, { ...CASE, filePath: 'tests/b.spec.ts', title: ' ' }];
    expect(localRunNamedCases(cases)).toEqual([CASE, cases[2]]);
    expect(localRunNamedCases(cases, 'grep')).toEqual([CASE, cases[1]]);
    expect(buildLocalRunPlan([{ ...CASE, filePath: '/' }])).toEqual([]);
  });
});

describe('a title that starts with a dash', () => {
  test('is passed in the --grep argument itself, never as an argument of its own', () => {
    const [step] = buildLocalRunPlan([{ ...CASE, title: '-1 item is shown' }], { mode: 'grep' });
    expect(step!.args).toEqual([`--grep=${full('-1 item is shown')}`, '--project=chromium']);
    expect(step!.display).toBe(`playwright test --grep="${full('-1 item is shown')}" --project=chromium`);
  });
});

describe('the summary of a local run step', () => {
  const cases = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      ...CASE,
      filePath: `tests/s${i}.spec.ts`,
      title: `test ${i}`,
      line: i + 1,
    }));

  test('keeps a short command whole', () => {
    const [step] = buildLocalRunPlan(cases(4), { trace: true });
    expect(step!.summary).toBe(step!.display);
  });

  test('shows three spec filters, counts the rest and keeps the options', () => {
    const [step] = buildLocalRunPlan(cases(143), { runMode: 'headed' });
    expect(step!.summary).toBe(
      'playwright test tests/s0.spec.ts:1 tests/s1.spec.ts:2 tests/s2.spec.ts:3 … 140 more --project=chromium --headed',
    );
  });

  test('shows three titles of a grep pattern and counts the rest', () => {
    const [step] = buildLocalRunPlan(cases(10), { mode: 'grep' });
    expect(step!.summary).toBe(
      `playwright test --grep="(${full('test 0')}|${full('test 1')}|${full('test 2')}|… 7 more)" --project=chromium`,
    );
  });

  test('counts and quotes grep titles that hold a backslash or a quote', () => {
    const list = cases(6);
    list[0] = { ...list[0]!, title: 'say "hi"' };
    list[1] = { ...list[1]!, title: 'ends with \\' };
    const [step] = buildLocalRunPlan(list, { mode: 'grep' });
    expect(step!.summary).toBe(
      `playwright test --grep="(${full('say \\"hi\\"')}|${full('ends with \\\\')}|${full('test 2')}|… 3 more)" --project=chromium`,
    );
  });
});

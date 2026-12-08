import { describe, test, expect } from 'vitest';
import { resolveCiRerunSettings } from '#shared/ci-rerun';
import {
  buildRerunCommand,
  buildRerunPlan,
  buildRetryArgs,
  fullTitlePattern,
  specTitlePattern,
  withRetryCases,
} from '#shared/retry-command';

/** A test's title as a re-run greps it without its spec. */
const byTitle = (title: string) => fullTitlePattern({ title });
/** A test's title as a re-run greps it after its spec's file name. */
const inSpec = (filePath: string, title: string) => specTitlePattern({ filePath, title });

describe('resolveCiRerunSettings', () => {
  test('defaults to disabled with no targets', () => {
    expect(resolveCiRerunSettings(null)).toEqual({ enabled: false });
    expect(resolveCiRerunSettings({})).toEqual({ enabled: false });
  });

  test('keeps a fully specified target and trims values', () => {
    const resolved = resolveCiRerunSettings({
      enabled: true,
      github: { workflow: ' e2e.yml ', ref: 'main', inputName: 'args' },
    });
    expect(resolved).toEqual({ enabled: true, github: { workflow: 'e2e.yml', ref: 'main', inputName: 'args' } });
  });

  test('drops an incomplete target rather than storing a half-configured one', () => {
    const resolved = resolveCiRerunSettings({
      enabled: true,
      github: { workflow: 'e2e.yml', ref: '', inputName: 'args' },
      gitlab: { ref: 'main', variableName: 'PIWI_RERUN_ARGS' },
    });
    expect(resolved.github).toBeUndefined();
    expect(resolved.gitlab).toEqual({ ref: 'main', variableName: 'PIWI_RERUN_ARGS' });
  });
});

describe('buildRerunCommand', () => {
  test('names the files, the titles and the projects, so a moved line still matches', () => {
    expect(
      buildRerunCommand([
        { filePath: 'a.spec.ts', title: 'pays', line: 1, projectName: 'chromium' },
        { filePath: 'b.spec.ts', title: 'refunds', line: 2, projectName: 'firefox' },
      ]),
    ).toBe(
      `npx playwright test "/a.spec.ts" "/b.spec.ts" -g "${inSpec('a.spec.ts', 'pays')}|${inSpec('b.spec.ts', 'refunds')}" --project="chromium" --project="firefox"`,
    );
  });

  test('runs every project when one name cannot be quoted for every shell', () => {
    expect(
      buildRerunCommand([
        { filePath: 'a.spec.ts', title: 'a', line: 1, projectName: 'chromium' },
        { filePath: 'b.spec.ts', title: 'b', line: 2, projectName: 'Edge 100%' },
      ]),
    ).toBe(
      `npx playwright test "/a.spec.ts" "/b.spec.ts" -g "${inSpec('a.spec.ts', 'a')}|${inSpec('b.spec.ts', 'b')}"`,
    );
  });

  test('is empty when the cases name no file and no title, rather than run every test', () => {
    expect(buildRerunCommand([{ filePath: '', title: '', line: 3, projectName: 'chromium' }])).toBe('');
    expect(buildRerunCommand([{ filePath: '-u', title: '', line: null, projectName: null }])).toBe('');
    expect(buildRerunCommand([{ filePath: '', title: 'pays', line: null, projectName: null }])).toBe(
      `npx playwright test -g "${byTitle('pays')}"`,
    );
  });

  test('keeps every case: a title that cannot name its test drops the titles, a path that cannot the files', () => {
    const a = { filePath: 'a.spec.ts', title: '$', line: 1, projectName: null };
    const b = { filePath: 'b.spec.ts', title: 'pays', line: 2, projectName: null };
    expect(buildRerunCommand([a, b])).toBe('npx playwright test "/a.spec.ts" "/b.spec.ts"');
    expect(buildRerunCommand([{ ...a, filePath: '.', title: 'refunds' }, b])).toBe(
      `npx playwright test -g "${byTitle('refunds')}|${byTitle('pays')}"`,
    );
    expect(buildRerunCommand([{ ...a, filePath: '.' }, b])).toBe('npx playwright test "/b.spec.ts"');
  });

  test('names the cases it leaves out', () => {
    const titleOnly = { filePath: '.', title: 'refunds', line: 1, projectName: null };
    const fileOnly = { filePath: 'b.spec.ts', title: '$', line: 2, projectName: null };
    expect(buildRerunPlan([titleOnly, fileOnly])).toEqual({
      command: 'npx playwright test "/b.spec.ts"',
      leftOut: [titleOnly],
    });
    expect(buildRerunPlan([{ ...titleOnly, title: '' }])).toEqual({
      command: '',
      leftOut: [{ ...titleOnly, title: '' }],
    });
    expect(buildRerunPlan([fileOnly]).leftOut).toEqual([]);
  });

  test('is empty when only titles name the tests and they would make the command too long', () => {
    const cases = Array.from({ length: 200 }, (_, i) => ({
      filePath: '',
      title: `a long title for the test number ${i}`,
      line: i + 1,
      projectName: null,
    }));
    expect(buildRerunCommand(cases)).toBe('');
  });

  test('drops the titles when they would make the command too long', () => {
    const cases = Array.from({ length: 200 }, (_, i) => ({
      filePath: 'tests/long.spec.ts',
      title: `a long title for the test number ${i}`,
      line: i + 1,
      projectName: null,
    }));
    expect(buildRerunCommand(cases)).toBe('npx playwright test "/tests/long.spec.ts"');
  });

  test('never passes a spec that would be read as an option', () => {
    expect(buildRerunCommand([{ filePath: '-u', title: 't', line: null, projectName: null }])).toBe(
      `npx playwright test -g "${byTitle('t')}"`,
    );
  });

  test('runs the whole suite without cases', () => {
    expect(buildRerunCommand([])).toBe('npx playwright test');
  });
});

describe('buildRetryArgs', () => {
  test('emits file:line specs and a shared --project, without the runner prefix', () => {
    const args = buildRetryArgs([
      { filePath: 'tests/checkout.spec.ts', title: 'pays', line: 12, projectName: 'chromium' },
      { filePath: 'tests/checkout.spec.ts', title: 'refunds', line: 40, projectName: 'chromium' },
    ]);
    expect(args).toBe('"/tests/checkout.spec.ts:12" "/tests/checkout.spec.ts:40" --project="chromium"');
  });

  test('names each project when the cases span more than one', () => {
    const args = buildRetryArgs([
      { filePath: 'a.spec.ts', title: 'a', line: 1, projectName: 'chromium' },
      { filePath: 'b.spec.ts', title: 'b', line: 2, projectName: 'firefox' },
    ]);
    expect(args).toBe('"/a.spec.ts:1" "/b.spec.ts:2" --project="chromium" --project="firefox"');
  });

  test('never passes a spec that would be read as an option', () => {
    expect(
      buildRetryArgs([
        { filePath: '-u', title: 'u', line: null, projectName: null },
        { filePath: 'ok.spec.ts', title: 'ok', line: 3, projectName: null },
      ]),
    ).toBe('"/ok.spec.ts:3"');
  });

  test('names a file without a line once', () => {
    const args = buildRetryArgs([
      { filePath: 'tests/x.spec.ts', title: 'x', line: null, projectName: null },
      { filePath: 'tests/x.spec.ts', title: 'y', line: null, projectName: null },
    ]);
    expect(args).toBe('"/tests/x.spec.ts"');
  });

  test('falls back to the file path when a case has no line', () => {
    const args = buildRetryArgs([{ filePath: 'tests/x.spec.ts', title: 'x', line: null, projectName: null }]);
    expect(args).toBe('"/tests/x.spec.ts"');
  });

  test('normalizes Windows separators', () => {
    const args = buildRetryArgs([{ filePath: 'tests\\win.spec.ts', title: 'w', line: 5, projectName: null }]);
    expect(args).toBe('"/tests/win.spec.ts:5"');
  });
});

describe('resolveCiRerunSettings with a CI server', () => {
  test('keeps the dispatch target and a resolved Jenkins target', () => {
    const resolved = resolveCiRerunSettings({
      enabled: true,
      via: 'ci-server',
      ciServer: { preset: 'jenkins', baseUrl: ' https://jenkins.example.com ', rerun: { job: ' polaris/e2e ' } },
    } as never);
    expect(resolved).toEqual({
      enabled: true,
      via: 'ci-server',
      ciServer: {
        preset: 'jenkins',
        baseUrl: 'https://jenkins.example.com/',
        rerun: { job: 'polaris/e2e', argsParameter: 'PIWI_RERUN_ARGS', dispatchParameter: 'PIWI_ORIGIN_REF' },
      },
    });
  });

  test('stores no `via` for the repository default, and drops a target that cannot dispatch', () => {
    expect(resolveCiRerunSettings({ enabled: true, via: 'repository' })).toEqual({ enabled: true });
    expect(
      resolveCiRerunSettings({ enabled: true, via: 'ci-server', ciServer: { preset: 'jenkins', rerun: {} } } as never),
    ).toEqual({ enabled: true, via: 'ci-server' });
    expect(
      resolveCiRerunSettings({
        enabled: true,
        ciServer: { preset: 'jenkins', baseUrl: 'https://user:pw@jenkins.example.com/', rerun: { job: 'e2e' } },
      } as never).ciServer?.baseUrl,
    ).toBeUndefined();
  });
});

describe('withRetryCases', () => {
  const ready = { available: true, reason: null, provider: 'github' };

  test('makes a re-run unavailable when no case has a file path it can name', () => {
    expect(withRetryCases(ready, [{ filePath: '', title: 't', line: 1, projectName: null }])).toEqual({
      ...ready,
      available: false,
      reason: 'None of these tests has a file path a re-run can name.',
    });
  });

  test('keeps an available re-run with a case it can name, and an unavailable one as it is', () => {
    const named = [{ filePath: 'a.spec.ts', title: 't', line: 1, projectName: null }];
    expect(withRetryCases(ready, named)).toBe(ready);
    const off = { available: false, reason: 'CI re-run is off', provider: null };
    expect(withRetryCases(off, [])).toBe(off);
  });
});

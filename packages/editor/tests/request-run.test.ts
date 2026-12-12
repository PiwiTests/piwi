/**
 * The checks a target runs before it asks about a run request, and the command it builds: by `file:line` on the
 * request's commit, by title off it or with changes, a failed check leaving no command.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { requiredTagsGrepInvert, type EnvironmentForRun } from '@piwitests/core/environments';
import { specFileArgument, specFilePattern, type RunTestsRequest } from '@piwitests/core/run-request';
import {
  argsLength,
  planRequestedRun,
  REQUESTED_RUN_ARGS_MAX_CHARS,
  type ReadBrowserNeeds,
  requestedRunArgs,
  requestedRunDisplay,
} from '../src/request-run';

const STAGING: EnvironmentForRun = {
  id: 4,
  key: 'staging',
  name: 'Staging',
  protected: false,
  requiredTags: [],
  envFile: '.env.staging',
};
const PRODUCTION: EnvironmentForRun = {
  id: 5,
  key: 'production',
  name: 'Production',
  protected: true,
  requiredTags: ['@smoke', '@readonly'],
  envFile: null,
};

let folder: string;

function git(...args: string[]): string {
  return execFileSync('git', args, {
    cwd: folder,
    encoding: 'utf-8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Robin',
      GIT_AUTHOR_EMAIL: 'robin@example.com',
      GIT_COMMITTER_NAME: 'Robin',
      GIT_COMMITTER_EMAIL: 'robin@example.com',
    },
  }).trim();
}

function request(overrides: Partial<RunTestsRequest> = {}): RunTestsRequest {
  return {
    id: 'f'.repeat(32),
    kind: 'run',
    projectId: 1,
    tests: [
      { filePath: 'tests/checkout.spec.ts', title: 'pays with a saved card', line: 12, projectName: 'chromium' },
      { filePath: 'tests/checkout.spec.ts', title: 'refunds (partly)', line: 30, projectName: 'chromium' },
    ],
    options: { headed: true },
    source: {},
    ...overrides,
  };
}

beforeEach(() => {
  folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-request-run-')));
  fs.mkdirSync(path.join(folder, 'tests'));
  fs.writeFileSync(path.join(folder, 'tests', 'checkout.spec.ts'), '');
  fs.writeFileSync(path.join(folder, 'playwright.config.ts'), 'export default {};\n');
  fs.mkdirSync(path.join(folder, 'node_modules', '@playwright', 'test'), { recursive: true });
  fs.writeFileSync(
    path.join(folder, 'node_modules', '@playwright', 'test', 'package.json'),
    '{"name":"@playwright/test"}',
  );
  fs.writeFileSync(path.join(folder, '.gitignore'), 'node_modules\n');
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'start');
});

afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

describe('requestedRunArgs', () => {
  test('selects each test by its line, then the project and the options', () => {
    const spec = path.join(folder, 'tests', 'checkout.spec.ts');
    const args = requestedRunArgs(
      request({ options: { headed: true, trace: 'on', repeatEach: 3, workers: 2 } }),
      folder,
      false,
    );
    expect(args).toEqual([
      specFileArgument(spec, 12),
      specFileArgument(spec, 30),
      '--project=chromium',
      '--headed',
      '--trace=on',
      '--repeat-each=3',
      '--retries=0',
      '--workers=2',
    ]);
  });

  test('on Windows, each spec by its file: URL too', () => {
    const spec = path.join(folder, 'tests', 'checkout.spec.ts');
    const url = pathToFileURL(spec, { windows: true }).href;
    expect(requestedRunArgs(request(), folder, false, true).slice(0, 2)).toEqual([
      specFileArgument(spec, 12, url),
      specFileArgument(spec, 30, url),
    ]);
    expect(requestedRunArgs(request(), folder, true, true)[0]).toBe(specFilePattern(spec, url));
  });

  test('by title, each spec file once and one --grep of the escaped titles, in one element', () => {
    const args = requestedRunArgs(request({ options: { headed: false, project: 'firefox' } }), folder, true);
    expect(args).toEqual([
      specFilePattern(path.join(folder, 'tests', 'checkout.spec.ts')),
      '--grep=(?:^| )(?:pays with a saved card|refunds \\(partly\\))(?: @\\S+)*$',
      '--project=firefox',
    ]);
  });

  test('for a protected environment, keeps the run to the tests carrying one of its required tags, last', () => {
    const spec = path.join(folder, 'tests', 'checkout.spec.ts');
    const args = requestedRunArgs(request(), folder, false, false, PRODUCTION);
    expect(args).toEqual([
      specFileArgument(spec, 12),
      specFileArgument(spec, 30),
      '--project=chromium',
      '--headed',
      `--grep-invert=${requiredTagsGrepInvert(['@smoke', '@readonly'])}`,
    ]);
    // Another environment adds nothing: its variables go to the process.
    expect(requestedRunArgs(request(), folder, false, false, STAGING)).toEqual(
      requestedRunArgs(request(), folder, false, false),
    );
  });

  test('a test with no line never runs its whole file: the request goes by title', () => {
    const args = requestedRunArgs(
      request({
        tests: [{ filePath: 'tests/checkout.spec.ts', title: 'pays with a saved card', line: null, projectName: null }],
      }),
      folder,
      false,
    );
    expect(args).toEqual([
      specFilePattern(path.join(folder, 'tests', 'checkout.spec.ts')),
      '--grep=(?:^| )(?:pays with a saved card)(?: @\\S+)*$',
      '--headed',
    ]);
  });
});

describe('planRequestedRun', () => {
  test('on the request’s commit, every check passes and the tests go by line', async () => {
    const commit = git('rev-parse', 'HEAD');
    const plan = await planRequestedRun(request({ source: { branch: 'main', commit } }), folder);
    expect(plan.runnable).toBe(true);
    expect(plan.byTitle).toBe(false);
    expect(plan.checks.map((c) => `${c.id}:${c.level}`)).toEqual([
      'folder:ok',
      'specs:ok',
      'playwright:ok',
      'commit:ok',
    ]);
    expect(plan.args[0]).toBe(specFileArgument(path.join(folder, 'tests', 'checkout.spec.ts'), 12));
    expect(plan.display.startsWith('npx playwright test ')).toBe(true);
    expect(plan).toMatchObject({ branch: 'main', commit });
  });

  test('starts the command with the project’s run variables, and names them among the checks', async () => {
    const commit = git('rev-parse', 'HEAD');
    const variables = [
      { name: 'TENANT', value: 'acme' },
      { name: 'REGION', value: 'eu west' },
    ];
    const plan = await planRequestedRun(request({ source: { commit } }), folder, [], { ok: true, value: variables });
    expect(plan.runnable).toBe(true);
    expect(plan.variables).toEqual(variables);
    expect(plan.checks.find((c) => c.id === 'variables')).toEqual({
      id: 'variables',
      level: 'ok',
      code: 'variables-set',
      args: { variables: "TENANT=acme REGION='eu west'" },
      message: "Runs with the project's run variables: TENANT=acme REGION='eu west'.",
    });
    expect(plan.display).toMatch(
      process.platform === 'win32'
        ? /^\$env:TENANT='acme'; \$env:REGION='eu west'; npx playwright test /
        : /^TENANT=acme REGION='eu west' npx playwright test /,
    );
    // The arguments stay the command's alone: the variables go to the process's environment.
    expect(plan.args.some((arg) => arg.includes('TENANT'))).toBe(false);
  });

  test('runs for the environment the request names: its key and variables in the command, a check naming it', async () => {
    const commit = git('rev-parse', 'HEAD');
    const variables = [{ name: 'TEST_ENV', value: 'staging' }];
    const plan = await planRequestedRun(request({ source: { commit } }), folder, [], {
      ok: true,
      value: variables,
      environment: STAGING,
    });
    expect(plan).toMatchObject({ runnable: true, variables, environment: STAGING });
    expect(plan.checks.find((c) => c.id === 'environment')).toEqual({
      id: 'environment',
      level: 'ok',
      code: 'environment-set',
      args: { environment: 'Staging', key: 'staging' },
      message: 'Runs for Staging: PIWI_ENVIRONMENT=staging.',
    });
    expect(plan.display).toMatch(
      process.platform === 'win32'
        ? /^\$env:TEST_ENV='staging'; \$env:PIWI_ENVIRONMENT='staging'; npx playwright test /
        : /^TEST_ENV=staging PIWI_ENVIRONMENT=staging npx playwright test /,
    );
    expect(plan.args.some((arg) => arg.includes('staging'))).toBe(false);
  });

  test('a protected environment warns, keeps the run to its required tags and shows the filter in the command', async () => {
    const commit = git('rev-parse', 'HEAD');
    const plan = await planRequestedRun(request({ source: { commit } }), folder, [], {
      ok: true,
      value: [],
      environment: PRODUCTION,
    });
    expect(plan.runnable).toBe(true);
    expect(plan.checks.find((c) => c.id === 'environment')).toEqual({
      id: 'environment',
      level: 'warn',
      code: 'environment-protected',
      args: { environment: 'Production', key: 'production', tags: '@smoke, @readonly' },
      message:
        'Runs for Production, a protected environment: only the tests tagged @smoke, @readonly run, beside the setup and teardown projects they depend on, which Playwright runs whole.',
    });
    const filter = `--grep-invert=${requiredTagsGrepInvert(['@smoke', '@readonly'])}`;
    expect(plan.args[plan.args.length - 1]).toBe(filter);
    expect(plan.display.endsWith(` '${filter}'`)).toBe(true);
  });

  test('the command shown quotes what a shell would read, in the shell of the machine', () => {
    const args = ['tests/a.spec.ts:3', '--grep=(?:^| )(?:it’s paid)$', '--project=chromium'];
    expect(requestedRunDisplay(args, [{ name: 'TENANT', value: 'acme' }], STAGING, 'bash')).toBe(
      "TENANT=acme PIWI_ENVIRONMENT=staging npx playwright test tests/a.spec.ts:3 '--grep=(?:^| )(?:it’s paid)$' --project=chromium",
    );
    expect(requestedRunDisplay(args, [{ name: 'TENANT', value: 'acme' }], STAGING, 'powershell')).toBe(
      "$env:TENANT='acme'; $env:PIWI_ENVIRONMENT='staging'; npx playwright test tests/a.spec.ts:3 '--grep=(?:^| )(?:it’’s paid)$' --project=chromium",
    );
    expect(requestedRunDisplay(['tests/a.spec.ts'], [], null, 'bash')).toBe('npx playwright test tests/a.spec.ts');
  });

  test('a list of run variables a target refuses fails the check and leaves no command', async () => {
    const plan = await planRequestedRun(request(), folder, [], {
      ok: false,
      problems: ['NODE_OPTIONS is not a variable a project can set.'],
    });
    expect(plan.runnable).toBe(false);
    expect(plan.args).toEqual([]);
    expect(plan.display).toBe('');
    expect(plan.variables).toEqual([]);
    expect(plan.environment).toBeNull();
    expect(plan.checks.find((c) => c.id === 'variables')).toEqual({
      id: 'variables',
      level: 'fail',
      code: 'variables-invalid',
      args: { problems: 'NODE_OPTIONS is not a variable a project can set.' },
      message: "The project's run variables cannot be set: NODE_OPTIONS is not a variable a project can set.",
    });
  });

  test('off the request’s commit, or with changes, warns and selects by title', async () => {
    const plan = await planRequestedRun(
      request({ source: { branch: 'main', commit: '9f8e7d6'.padEnd(40, '0') } }),
      folder,
    );
    expect(plan.runnable).toBe(true);
    expect(plan.byTitle).toBe(true);
    const warning = plan.checks.find((c) => c.id === 'commit')!;
    expect(warning.level).toBe('warn');
    expect(warning.message).toMatch(/on main at [0-9a-f]{7}; the run you came from was on main at 9f8e7d6/);

    fs.writeFileSync(path.join(folder, 'tests', 'checkout.spec.ts'), '// edited\n');
    const changed = await planRequestedRun(request({ source: { commit: git('rev-parse', 'HEAD') } }), folder);
    expect(changed.byTitle).toBe(true);
    expect(changed.checks.find((c) => c.id === 'changes')?.level).toBe('warn');
  });

  test('a missing folder, spec, config or Playwright fails with no command', async () => {
    const none = await planRequestedRun(request(), null);
    expect(none.runnable).toBe(false);
    expect(none.args).toEqual([]);
    expect(none.display).toBe('');
    expect(none.checks[0]).toMatchObject({ id: 'folder', level: 'fail' });

    const gone = await planRequestedRun(request(), path.join(folder, 'nowhere'));
    expect(gone.checks[0]?.message).toMatch(/no longer exists/);

    fs.rmSync(path.join(folder, 'playwright.config.ts'));
    fs.rmSync(path.join(folder, 'node_modules'), { recursive: true });
    const plan = await planRequestedRun(
      request({
        tests: [
          { filePath: 'tests/checkout.spec.ts', title: 'a', line: 1, projectName: null },
          { filePath: 'tests/missing.spec.ts', title: 'b', line: 1, projectName: null },
          { filePath: '../outside.spec.ts', title: 'c', line: 1, projectName: null },
        ],
      }),
      folder,
    );
    expect(plan.runnable).toBe(false);
    expect(plan.args).toEqual([]);
    const failed = Object.fromEntries(plan.checks.filter((c) => c.level === 'fail').map((c) => [c.id, c.message]));
    expect(Object.keys(failed)).toEqual(['config', 'specs', 'playwright']);
    expect(failed.specs).toBe('Not in the folder: tests/missing.spec.ts, ../outside.spec.ts.');
  });

  test('the browsers the run’s projects need: a missing one fails with the command that installs it', async () => {
    const commit = git('rev-parse', 'HEAD');
    const asked: unknown[] = [];
    const needs =
      (installed: Record<string, boolean | null>): ReadBrowserNeeds =>
      async (configFile, projects, headed, env) => {
        asked.push({ configFile, projects, headed, env });
        return Object.entries(installed).map(([browser, is]) => ({
          project: browser,
          browser: browser as 'chromium' | 'firefox' | 'webkit',
          installed: is,
        }));
      };
    const variables = { ok: true as const, value: [{ name: 'TENANT', value: 'acme' }], environment: STAGING };
    const missing = await planRequestedRun(
      request({ source: { commit } }),
      folder,
      [],
      variables,
      needs({ webkit: false, chromium: false, firefox: true }),
    );
    expect(asked).toEqual([
      {
        configFile: path.join(folder, 'playwright.config.ts'),
        projects: ['chromium'],
        headed: true,
        env: { TENANT: 'acme', PIWI_ENVIRONMENT: 'staging' },
      },
    ]);
    expect(missing.runnable).toBe(false);
    expect(missing.display).toBe('');
    expect(missing.checks.find((c) => c.id === 'browsers')).toEqual({
      id: 'browsers',
      level: 'fail',
      code: 'browsers-missing',
      args: { browsers: 'chromium, webkit', command: 'npx playwright install chromium webkit' },
      message:
        "Browsers not installed for the folder's Playwright: chromium, webkit. Run `npx playwright install chromium webkit` in the folder, then check again.",
    });

    const installed = await planRequestedRun(
      request({ source: { commit } }),
      folder,
      [],
      undefined,
      needs({ chromium: true, msedge: null }),
    );
    expect(installed.runnable).toBe(true);
    expect(installed.checks.map((c) => `${c.id}:${c.level}`)).toEqual([
      'folder:ok',
      'specs:ok',
      'playwright:ok',
      'browsers:ok',
      'commit:ok',
    ]);

    // Nothing Playwright could tell, or only branded browsers: no row.
    for (const answer of [null, [{ project: 'edge', browser: 'chromium' as const, installed: null }]]) {
      const plan = await planRequestedRun(request({ source: { commit } }), folder, [], undefined, async () => answer);
      expect(plan.runnable).toBe(true);
      expect(plan.checks.some((c) => c.id === 'browsers')).toBe(false);
    }

    // Another check failed: Playwright is not asked.
    asked.length = 0;
    const busy = await planRequestedRun(request(), folder, [folder], undefined, needs({ chromium: false }));
    expect(busy.checks.some((c) => c.id === 'browsers')).toBe(false);
    expect(asked).toEqual([]);
  });

  test('a folder another run is going in fails, by its real path', async () => {
    const link = `${folder}-link`;
    fs.symlinkSync(folder, link);
    try {
      const plan = await planRequestedRun(request(), folder, [link]);
      expect(plan.runnable).toBe(false);
      expect(plan.args).toEqual([]);
      expect(plan.checks.find((c) => c.id === 'busy')).toMatchObject({
        level: 'fail',
        message: 'Another run is going in this folder: this one can run once it ends.',
      });

      const elsewhere = await planRequestedRun(request(), folder, [path.join(folder, 'tests'), '/nowhere']);
      expect(elsewhere.checks.some((c) => c.id === 'busy')).toBe(false);
    } finally {
      fs.rmSync(link);
    }
  });

  test('a command past the cap fails and asks for fewer tests; one under it runs', async () => {
    const title = 'x'.repeat(400);
    const tests = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        filePath: 'tests/checkout.spec.ts',
        title: `${title} ${i}`,
        line: null,
        projectName: null,
      }));
    const long = await planRequestedRun(request({ tests: tests(80) }), folder);
    expect(long.runnable).toBe(false);
    expect(long.checks.find((c) => c.id === 'command')).toMatchObject({
      level: 'fail',
      message: 'The command for these tests is longer than 24,000 characters: ask for fewer tests.',
    });

    const short = await planRequestedRun(request({ tests: tests(20) }), folder);
    expect(short.runnable).toBe(true);
    expect(argsLength(short.args)).toBeLessThanOrEqual(REQUESTED_RUN_ARGS_MAX_CHARS);
  });
});

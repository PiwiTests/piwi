import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import type * as ChildProcess from 'node:child_process';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { formatPlanReasons, isPlannedRun, runPlanCommand, runPlannedRun } from '../src/cli/plan.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return { ...actual, spawn: vi.fn() };
});

describe('isPlannedRun', () => {
  it('is true for --reuse and --plan before the Playwright arguments', () => {
    expect(isPlannedRun(['smoke', '--reuse'])).toBe(true);
    expect(isPlannedRun(['--plan', '5'])).toBe(true);
    expect(isPlannedRun(['--plan=5'])).toBe(true);
    expect(isPlannedRun(['smoke'])).toBe(false);
    expect(isPlannedRun(['smoke', '--', '--reuse'])).toBe(false);
  });
});

describe('formatPlanReasons', () => {
  it('lists the reasons tests run, never the reused ones', () => {
    expect(formatPlanReasons({ reused: 9, changed: 2, flaky: 1 })).toBe('2 changed, 1 flaky');
    expect(formatPlanReasons({ reused: 3 })).toBe('');
    expect(formatPlanReasons({ 'deployed-version-unknown': 4 })).toBe('4 deployed version unknown');
  });
});

describe('planned runs', () => {
  const env = { PIWI_DASHBOARD_URL: 'https://dash.example', PIWI_API_KEY: 'k', PIWI_PROJECT_NAME: 'Web' };
  const SOURCE = 'a'.repeat(40);
  const SUMMARY = {
    selection: { key: 'full', version: null },
    counts: { candidates: 5, run: 2, reused: 3 },
    reasons: { reused: 3, changed: 2 },
  };
  const SKIP = ['[chromium] › tests/a.spec.ts › adds to cart', '[firefox] › tests/a.spec.ts › adds to cart'];
  let dir: string;
  let cwd: string;
  /** The commit of the test's checkout. */
  let head: string;
  let requests: Array<{ url: string; body: unknown }>;

  /** A dashboard that plans `full`, serves plan 9, or answers `status` to every plan route. */
  function dashboard(
    options: {
      up?: boolean;
      skip?: string[];
      commit?: string | null;
      worktree?: string;
      status?: number;
      environment?: string | null;
      args?: string[];
      source?: string;
    } = {},
  ): void {
    requests = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (options.up === false) throw new TypeError('fetch failed');
        if (url.endsWith('/api/projects/menu')) {
          return new Response(JSON.stringify({ items: [{ id: 7, name: 'Web' }] }), { status: 200 });
        }
        if (url.includes('/run-plans') && options.status) {
          return new Response(JSON.stringify({ message: 'Pass reuse is off for this project' }), {
            status: options.status,
          });
        }
        if (url.endsWith('/api/projects/7/run-plans/sources')) {
          return new Response(JSON.stringify({ candidates: 5, commits: [{ commit: options.source ?? SOURCE, tests: 3 }] }), {
            status: 200,
          });
        }
        if (url.endsWith('/api/projects/7/run-plans')) {
          return new Response(
            JSON.stringify({
              id: 9,
              expiresAt: '',
              ...SUMMARY,
              estimate: { runDurationMs: 0, reusedDurationMs: 0 },
            }),
            { status: 200 },
          );
        }
        if (url.includes('/api/projects/7/run-plans/9')) {
          const plan = {
            id: 9,
            commit: options.commit === undefined ? head : options.commit,
            worktree: options.worktree ?? 'clean',
            ...(options.environment !== undefined ? { environment: options.environment } : {}),
            expiresAt: '',
            ...SUMMARY,
            args: options.args ?? [],
            skip: options.skip ?? SKIP,
            reused: [],
          };
          return new Response(JSON.stringify(plan), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      }),
    );
  }

  /** The content of each run's skip list, read while Playwright would be running. */
  let lists: string[];

  /** The Playwright the checkout installs, which `git status` does not count. */
  function installed(version: string): void {
    const pkg = path.join(dir, 'node_modules', '@playwright', 'test');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@playwright/test', version }));
  }

  function spawned(): Array<{ args: string[]; env: NodeJS.ProcessEnv }> {
    return vi.mocked(spawn).mock.calls.map((c) => {
      const call = c as unknown as [string, string[], { env: NodeJS.ProcessEnv }];
      return { args: call[1].slice(call[1].indexOf('test') + 1), env: call[2].env };
    });
  }

  beforeEach(() => {
    // A clean checkout of one commit, which the source commit of the stub dashboard is not in.
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-plan-')));
    cwd = process.cwd();
    process.chdir(dir);
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf-8' }).trim();
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'init');
    head = git('rev-parse', 'HEAD');
    fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), 'node_modules/\n');
    installed('1.61.3');
    lists = [];
    vi.mocked(spawn).mockImplementation(((_cmd: string, args: string[]) => {
      const at = args.indexOf('--test-list-invert');
      if (at !== -1) lists.push(fs.readFileSync(args[at + 1]!, 'utf-8'));
      const child = new EventEmitter();
      setImmediate(() => child.emit('exit', 0));
      return child;
    }) as unknown as typeof spawn);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.chdir(cwd);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.mocked(spawn).mockReset();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('runs the selection less the reused tests, sharded by Playwright, and removes the list after', async () => {
    dashboard();
    expect(await runPlannedRun(['--plan', '9', '--shard', '2/3', '--', '--workers=1'], env)).toBe(0);
    expect(requests[requests.length - 1]!.url).toBe('https://dash.example/api/projects/7/run-plans/9');
    const [run] = spawned();
    const listPath = run!.args[run!.args.indexOf('--test-list-invert') + 1]!;
    expect(run!.args).toEqual(['--test-list-invert', listPath, '--shard=2/3', '--pass-with-no-tests', '--workers=1']);
    expect(lists).toEqual([`${SKIP.join('\n')}\n`]);
    expect(run!.env.PIWI_PLAN).toBe('9');
    expect(fs.existsSync(listPath)).toBe(false);
  });

  it('has the reporter skip the reused tests with Playwright 1.62 or later in the project, with no list', async () => {
    installed('1.62.0');
    dashboard();
    expect(await runPlannedRun(['--plan', '9', '--shard', '2/3', '--', '--workers=1'], env)).toBe(0);
    const [run] = spawned();
    expect(run!.args).toEqual(['--shard=2/3', '--pass-with-no-tests', '--workers=1']);
    expect(lists).toEqual([]);
    expect(run!.env.PIWI_PLAN).toBe('9');
    expect(run!.env.PIWI_PLAN_SKIP).toBe('true');
  });

  it('passes the list below Playwright 1.62, and no PIWI_PLAN_SKIP a shell left set', async () => {
    dashboard();
    expect(await runPlannedRun(['--plan', '9'], { ...env, PIWI_PLAN_SKIP: 'true' })).toBe(0);
    expect(spawned()[0]!.args[0]).toBe('--test-list-invert');
    expect(spawned()[0]!.env.PIWI_PLAN_SKIP).toBeUndefined();
  });

  it('runs a stored plan in the environment it was made for, and never in another', async () => {
    dashboard({ environment: 'staging' });
    expect(await runPlannedRun(['--plan', '9'], env)).toBe(0);
    expect(spawned()[0]!.env.PIWI_ENVIRONMENT).toBe('staging');
    expect(spawned()[0]!.args[0]).toBe('--test-list-invert');

    vi.mocked(spawn).mockClear();
    dashboard({ environment: 'staging' });
    expect(await runPlannedRun(['--plan', '9', '--environment', 'STAGING'], env)).toBe(0);
    expect(spawned()[0]!.args[0]).toBe('--test-list-invert');

    vi.mocked(spawn).mockClear();
    dashboard({ environment: 'staging' });
    expect(await runPlannedRun(['--plan', '9', '--environment', 'qa'], env)).toBe(0);
    expect(spawned()[0]!.args).toEqual([]);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('was made for the environment staging'));
  });

  it('runs the selection plain when the plan reuses nothing', async () => {
    dashboard({ skip: [] });
    expect(await runPlannedRun(['--plan', '9'], env)).toBe(0);
    expect(spawned()[0]!.args).toEqual(['--pass-with-no-tests']);
  });

  it('passes --pass-with-no-tests to every run of a plan that reuses nothing, sharded or not, once', async () => {
    dashboard({ skip: [], args: ['tests/a.spec.ts:3'] });
    expect(await runPlannedRun(['--plan', '9', '--shard', '1/2'], env)).toBe(0);
    expect(spawned()[0]!.args).toEqual(['tests/a.spec.ts:3', '--shard=1/2', '--pass-with-no-tests']);

    vi.mocked(spawn).mockClear();
    dashboard({ skip: [], args: ['tests/a.spec.ts:3'] });
    expect(await runPlannedRun(['--plan', '9', '--shard', '1/2', '--', '--pass-with-no-tests'], env)).toBe(0);
    expect(spawned()[0]!.args).toEqual(['tests/a.spec.ts:3', '--shard=1/2', '--pass-with-no-tests']);

    vi.mocked(spawn).mockClear();
    dashboard({ skip: [], args: ['tests/a.spec.ts:3'] });
    expect(await runPlannedRun(['--plan', '9'], env)).toBe(0);
    expect(spawned()[0]!.args).toEqual(['tests/a.spec.ts:3', '--pass-with-no-tests']);

    vi.mocked(spawn).mockClear();
    dashboard({ skip: [], args: ['tests/a.spec.ts:3'] });
    expect(await runPlannedRun(['--plan', '9', '--', '--pass-with-no-tests'], env)).toBe(0);
    expect(spawned()[0]!.args).toEqual(['tests/a.spec.ts:3', '--pass-with-no-tests']);
  });

  it('leaves --pass-with-no-tests out when the run’s own arguments choose tests, so their typo fails', async () => {
    const own = async (argv: string[]) => {
      vi.mocked(spawn).mockClear();
      dashboard({ skip: [], args: ['tests/a.spec.ts:3'] });
      expect(await runPlannedRun(['--plan', '9', ...argv], env)).toBe(0);
      return spawned()[0]!.args;
    };
    expect(await own(['--', '--grep', '@smoek'])).toEqual(['tests/a.spec.ts:3', '--grep', '@smoek']);
    expect(await own(['--', '-G=@slow'])).toEqual(['tests/a.spec.ts:3', '-G=@slow']);
    expect(await own(['--', 'tests/typo.spec.ts'])).toEqual(['tests/a.spec.ts:3', 'tests/typo.spec.ts']);
    expect(await own(['--', '--last-failed'])).toEqual(['tests/a.spec.ts:3', '--last-failed']);
    expect(await own(['--', '--only-changed', 'main'])).toEqual(['tests/a.spec.ts:3', '--only-changed', 'main']);
    expect(await own(['--shard', '1/2', '--', '-g', 'x'])).toEqual(['tests/a.spec.ts:3', '--shard=1/2', '-g', 'x']);
    // Options that choose no tests keep it: a value an option takes is no file filter, and Playwright refuses a
    // project it does not know.
    expect(await own(['--', '--workers', '2', '--project', 'firefox', '--reporter', 'dot'])).toEqual([
      'tests/a.spec.ts:3',
      '--pass-with-no-tests',
      '--workers',
      '2',
      '--project',
      'firefox',
      '--reporter',
      'dot',
    ]);

    vi.mocked(spawn).mockClear();
    dashboard();
    expect(await runPlannedRun(['full', '--reuse', '--', '--grep', '@smoek'], env)).toBe(0);
    expect(spawned()[0]!.args).not.toContain('--pass-with-no-tests');
  });

  it('runs the whole suite in a shard whose checkout is not at the plan’s commit', async () => {
    dashboard({ commit: 'b'.repeat(40) });
    expect(await runPlannedRun(['--plan', '9', '--shard', '1/2'], env)).toBe(0);
    expect(spawned()[0]!.args).toEqual([]);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('was made at bbbbbbbbbbbb'));
  });

  it('does not use a plan made in a dirty checkout, nor one in a dirty checkout', async () => {
    dashboard({ worktree: 'dirty' });
    await runPlannedRun(['--plan', '9'], env);
    expect(spawned()[0]!.args).toEqual([]);

    dashboard();
    fs.writeFileSync(path.join(dir, 'new.spec.ts'), '');
    await runPlannedRun(['--plan', '9'], env);
    expect(spawned()[1]!.args).toEqual([]);
  });

  it('refuses --plan without an id', async () => {
    dashboard();
    expect(await runPlannedRun(['smoke', '--plan'], env)).toBe(2);
    expect(spawned()).toEqual([]);
  });

  it('runs the whole suite, not a shard of it, when the plan cannot be read', async () => {
    dashboard({ up: false });
    expect(await runPlannedRun(['--plan', '9', '--shard', '2/3'], env)).toBe(0);
    expect(spawned()[0]!.args).toEqual([]);
    expect(spawned()[0]!.env.PIWI_SHARD).toBe('2/3');
  });

  it('exits 2 for a key or a project the dashboard does not know', async () => {
    dashboard({ status: 401 });
    expect(await runPlannedRun(['full', '--reuse'], env)).toBe(2);
    dashboard();
    expect(await runPlannedRun(['--plan', '9', '--project', 'other'], env)).toBe(2);
    expect(await runPlannedRun(['--plan', '9', '--project', '999'], env)).toBe(2);
    expect(console.error).toHaveBeenLastCalledWith(expect.stringContaining('no project 999 on this dashboard'));
    dashboard({ status: 403 });
    expect(await runPlannedRun(['full', '--reuse', '--project', '999'], env)).toBe(2);
    expect(spawned()).toEqual([]);
  });

  it('runs the whole suite for a plan that a project given by its id does not have', async () => {
    dashboard({ status: 404 });
    expect(await runPlannedRun(['--plan', '9', '--project', '7'], env)).toBe(0);
    expect(spawned()[0]!.args).toEqual([]);
  });

  it('exits 2 instead with --strict', async () => {
    dashboard({ up: false });
    expect(await runPlannedRun(['--plan', '9', '--strict'], env)).toBe(2);
    expect(spawned()).toEqual([]);
  });

  it('runs the whole suite for a plan whose arguments are not test filters, or exits 2 with --strict', async () => {
    dashboard({ args: ['tests/a.spec.ts', '--output=/tmp/elsewhere'] });
    expect(await runPlannedRun(['--plan', '9'], env)).toBe(0);
    expect(spawned()[0]!.args).toEqual([]);
    vi.mocked(spawn).mockClear();
    expect(await runPlannedRun(['--plan', '9', '--strict'], env)).toBe(2);
    expect(spawned()).toEqual([]);
  });

  it('fetches and diffs no source commit that is not a commit id', async () => {
    dashboard({ source: '--upload-pack=touch owned' });
    expect(await runPlannedRun(['full', '--reuse'], env)).toBe(0);
    const created = requests.find((r) => r.url.endsWith('/run-plans'))!;
    expect(created.body).toMatchObject({ diffs: [] });
    expect(fs.existsSync(path.join(dir, 'owned'))).toBe(false);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('which is not a commit id'));
  });

  it('plans with --reuse, sending no diff for a commit it cannot read, then runs the plan', async () => {
    dashboard();
    expect(await runPlannedRun(['full', '--reuse'], env)).toBe(0);
    const created = requests.find((r) => r.url.endsWith('/run-plans'))!;
    expect(created.body).toMatchObject({ selection: 'full', diffs: [], commit: head, worktree: 'clean' });
    expect(spawned()[0]!.args[0]).toBe('--test-list-invert');
  });

  it('plans for the environment the run reports, and has the run report it', async () => {
    dashboard();
    expect(await runPlannedRun(['full', '--reuse', '--environment', 'staging'], env)).toBe(0);
    const sources = requests.find((r) => r.url.endsWith('/run-plans/sources'))!;
    const created = requests.find((r) => r.url.endsWith('/run-plans'))!;
    expect(sources.body).toMatchObject({ selection: 'full', environment: 'staging' });
    expect(created.body).toMatchObject({ environment: 'staging' });
    expect(spawned()[0]!.env.PIWI_ENVIRONMENT).toBe('staging');

    dashboard();
    expect(await runPlanCommand(['full'], { ...env, PIWI_ENVIRONMENT: ' qa ' })).toBe(0);
    expect(requests.find((r) => r.url.endsWith('/run-plans'))!.body).toMatchObject({ environment: 'qa' });

    dashboard();
    expect(await runPlanCommand(['full'], env)).toBe(0);
    expect(requests.find((r) => r.url.endsWith('/run-plans'))!.body).toMatchObject({ environment: null });
  });

  it('runs the selection without reuse when the dashboard refuses to plan', async () => {
    dashboard({ status: 403 });
    expect(await runPlannedRun(['full', '--reuse'], env)).toBe(0);
    expect(spawned()[0]!.args).toEqual([]);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Pass reuse is off for this project'));
  });

  it('refuses --reuse in a sharded job', async () => {
    dashboard();
    expect(await runPlannedRun(['full', '--reuse', '--shard', '1/2'], env)).toBe(2);
    expect(spawned()).toEqual([]);
  });

  it('piwi plan prints the plan id on stdout', async () => {
    dashboard();
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await runPlanCommand(['full'], env)).toBe(0);
    expect(stdout).toHaveBeenCalledWith('9');
  });
});

import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import type * as ChildProcess from 'node:child_process';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseSelectArgs, runRun, runSelect } from '../src/cli/select.js';
import { readSelectionStamp } from '../src/internal/support/selection-env.js';
import { selectionArgsRefusal } from '../src/internal/support/selection-client.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return { ...actual, spawn: vi.fn() };
});

vi.mock('node:timers/promises', () => ({ setTimeout: async () => undefined }));

describe('parseSelectArgs', () => {
  const env = { PIWI_DASHBOARD_URL: 'https://dash.example', PIWI_API_KEY: 'k', PIWI_PROJECT_NAME: 'web' };

  it('reads the key, flags and env fallbacks', () => {
    const args = parseSelectArgs(['smoke', '--format', 'grep', '--budget', '5m', '--strict'], env);
    expect(args.key).toBe('smoke');
    expect(args.serverUrl).toBe('https://dash.example');
    expect(args.apiKey).toBe('k');
    expect(args.project).toBe('web');
    expect(args.format).toBe('grep');
    expect(args.budgetMs).toBe(300_000);
    expect(args.strict).toBe(true);
  });

  it('splits playwright passthrough args after --', () => {
    const args = parseSelectArgs(['smoke', '--', '--workers=1', '--headed'], env, [], 'piwi run');
    expect(args.key).toBe('smoke');
    expect(args.extra).toEqual(['--workers=1', '--headed']);
  });

  it('requires a server URL and a key', () => {
    expect(() => parseSelectArgs(['smoke'], { PIWI_DESKTOP_CONFIG: '/nonexistent/desktop.json' })).toThrow(/dashboard URL/);
    expect(() => parseSelectArgs(['--format', 'grep'], env)).toThrow(/selection key/);
  });

  it('reads the connection and the project from the .env of the folders it is given', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-select-env-'));
    try {
      fs.writeFileSync(
        path.join(folder, '.env'),
        'PIWI_DASHBOARD_URL=https://dash.example\nPIWI_API_KEY=pd_workspace\nPIWI_PROJECT_NAME=web\n',
      );
      expect(parseSelectArgs(['smoke'], { PIWI_DESKTOP_CONFIG: '/nonexistent/desktop.json' }, [folder])).toMatchObject({
        serverUrl: 'https://dash.example',
        apiKey: 'pd_workspace',
        project: 'web',
      });
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it('rejects an unparseable budget', () => {
    expect(() => parseSelectArgs(['smoke', '--budget', 'soon'], env)).toThrow(/--budget/);
  });

  it('accepts a well-formed shard and rejects a malformed one', () => {
    expect(parseSelectArgs(['smoke', '--shard', '2/4'], env).shard).toBe('2/4');
    expect(parseSelectArgs(['smoke'], env).shard).toBeNull();
    for (const shard of ['2of4', '0/4', '5/4', '1/100000']) {
      expect(() => parseSelectArgs(['smoke', '--shard', shard], env)).toThrow(/--shard/);
    }
  });

  it('reads the impact base ref and keeps the key as impact', () => {
    const args = parseSelectArgs(['impact', '--base', 'origin/main'], env);
    expect(args.key).toBe('impact');
    expect(args.base).toBe('origin/main');
    expect(parseSelectArgs(['smoke'], env).base).toBeNull();
    expect(() => parseSelectArgs(['impact', '--base=--output=x'], env)).toThrow(/--base must name a git ref/);
  });

  it('reads --format json as --json, for select alone', () => {
    expect(parseSelectArgs(['smoke', '--format', 'json'], env).json).toBe(true);
    expect(() => parseSelectArgs(['smoke', '--format', 'json'], env, [], 'piwi run')).toThrow(/cannot be run/);
    expect(() => parseSelectArgs(['smoke', '--format', 'yaml'], env)).toThrow(/--format/);
  });

  it('maps --fail-fast to a failure-first order', () => {
    expect(parseSelectArgs(['smoke', '--fail-fast'], env).order).toBe('failureLikelihood');
    expect(parseSelectArgs(['smoke'], env).order).toBeNull();
  });
});

describe('readSelectionStamp', () => {
  it('returns a stamp only when every field is present and well-formed', () => {
    expect(
      readSelectionStamp({
        PIWI_SELECTION: 'smoke',
        PIWI_SELECTION_VERSION: '7',
        PIWI_SELECTION_HASH: 'abc123',
        PIWI_SELECTION_COUNT: '42',
      }),
    ).toEqual({ key: 'smoke', version: 7, resolvedHash: 'abc123', resolvedCount: 42 });
  });

  it('returns null without a key or with a malformed field', () => {
    expect(readSelectionStamp({})).toBeNull();
    expect(readSelectionStamp({ PIWI_SELECTION: 'smoke', PIWI_SELECTION_VERSION: 'x' })).toBeNull();
    expect(
      readSelectionStamp({ PIWI_SELECTION: 'smoke', PIWI_SELECTION_VERSION: '1', PIWI_SELECTION_COUNT: '2' }),
    ).toBeNull(); // no hash
  });
});

describe('selectionArgsRefusal', () => {
  it('lets spec filters and grep patterns through', () => {
    expect(selectionArgsRefusal(['tests/a.spec.ts:3', 'b.spec.ts'])).toBeNull();
    expect(selectionArgsRefusal(['--grep', '(^| )adds to cart$', '-g', 'x', '--grep-invert', '-y'])).toBeNull();
    expect(selectionArgsRefusal(['--grep=checkout'])).toBeNull();
    expect(selectionArgsRefusal([])).toBeNull();
  });

  it('refuses any other option, a pattern option without its pattern and what is not a list of strings', () => {
    expect(selectionArgsRefusal(['--output=/tmp/x'])).toContain('--output=/tmp/x');
    expect(selectionArgsRefusal(['-c', 'other.config.ts'])).toContain('-c');
    expect(selectionArgsRefusal(['a.spec.ts', '--grep'])).toBe('--grep has no pattern');
    expect(selectionArgsRefusal(['a.spec.ts', 3])).not.toBeNull();
    expect(selectionArgsRefusal('a.spec.ts')).not.toBeNull();
  });
});

describe('runRun', () => {
  const env = { PIWI_DASHBOARD_URL: 'https://dash.example', PIWI_API_KEY: 'k' };
  const RESOLUTION = {
    key: 'smoke',
    version: 3,
    tests: [],
    resolvedHash: 'hash-1',
    estimate: { count: 2, totalDurationMs: null },
    warnings: [],
    materialization: { format: 'args', args: ['a.spec.ts:3', 'b.spec.ts:9'], command: '' },
  };
  let dir: string;
  let cwd: string;
  let stderr: ReturnType<typeof vi.spyOn>;

  /** A dashboard that lists project "Web" as id 7 and resolves `smoke`, or one that cannot be reached. */
  function dashboard(up: boolean): void {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (!up) throw new TypeError('fetch failed');
        if (url.endsWith('/api/projects/menu')) {
          return new Response(JSON.stringify({ items: [{ id: 7, name: 'Web' }] }), { status: 200 });
        }
        if (url.includes('/api/projects/7/selections/smoke/resolve')) {
          return new Response(JSON.stringify(RESOLUTION), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      }),
    );
  }

  /** The Playwright arguments and environment of the last spawn. */
  function lastSpawn(): { args: string[]; env: NodeJS.ProcessEnv } {
    const calls = vi.mocked(spawn).mock.calls;
    const call = calls[calls.length - 1] as unknown as [string, string[], { env: NodeJS.ProcessEnv }];
    return { args: call[1].slice(call[1].indexOf('test') + 1), env: call[2].env };
  }

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-select-')));
    cwd = process.cwd();
    process.chdir(dir);
    vi.mocked(spawn).mockImplementation((() => {
      const child = new EventEmitter();
      setImmediate(() => child.emit('exit', 0));
      return child;
    }) as unknown as typeof spawn);
    stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.chdir(cwd);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.mocked(spawn).mockReset();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('uses the cached selection when the dashboard is unreachable and the project is a name', async () => {
    dashboard(true);
    expect(await runRun(['smoke', '--project', 'web'], env)).toBe(0);
    expect(lastSpawn().args).toEqual(['a.spec.ts:3', 'b.spec.ts:9']);

    dashboard(false);
    expect(await runRun(['smoke', '--project', 'WEB', '--', '--workers=1'], env)).toBe(0);
    const { args, env: childEnv } = lastSpawn();
    expect(args).toEqual(['a.spec.ts:3', 'b.spec.ts:9', '--workers=1']);
    expect(childEnv.PIWI_SELECTION).toBe('smoke');
    expect(childEnv.PIWI_SELECTION_HASH).toBe('hash-1');
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('using the last resolution kept here'));
  });

  it('takes the project from PIWI_PROJECT_NAME', async () => {
    const named = { ...env, PIWI_PROJECT_NAME: 'Web' };
    dashboard(true);
    await runRun(['smoke'], named);
    dashboard(false);
    await runRun(['smoke'], named);
    expect(lastSpawn().args).toEqual(['a.spec.ts:3', 'b.spec.ts:9']);
  });

  it('runs the full suite when the dashboard is unreachable and nothing is cached', async () => {
    dashboard(false);
    expect(await runRun(['smoke', '--project', 'web', '--', '--workers=1'], env)).toBe(0);
    expect(lastSpawn().args).toEqual(['--workers=1']);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('no resolution is kept here — running the full suite'));
  });

  it('never passes Playwright an option the dashboard answered, nor caches it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/api/projects/menu')) {
          return new Response(JSON.stringify({ items: [{ id: 7, name: 'Web' }] }), { status: 200 });
        }
        const materialization = { format: 'args', args: ['a.spec.ts:3', '--output=/tmp/elsewhere'], command: '' };
        return new Response(JSON.stringify({ ...RESOLUTION, materialization }), { status: 200 });
      }),
    );
    expect(await runRun(['smoke', '--project', 'web'], env)).toBe(2);
    expect(spawn).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('"--output=/tmp/elsewhere" is not a test filter'));

    dashboard(false);
    expect(await runRun(['smoke', '--project', 'web'], env)).toBe(0);
    expect(lastSpawn().args).toEqual([]);
  });

  it('keeps an id and a name for the same project apart', async () => {
    dashboard(true);
    await runRun(['smoke', '--project', 'web'], env);

    dashboard(false);
    await runRun(['smoke', '--project', '7'], env);
    expect(lastSpawn().args).toEqual([]);

    dashboard(true);
    await runRun(['smoke', '--project', '7'], env);
    dashboard(false);
    await runRun(['smoke', '--project', '7'], env);
    expect(lastSpawn().args).toEqual(['a.spec.ts:3', 'b.spec.ts:9']);
  });

  it('keeps a budget apart', async () => {
    dashboard(true);
    await runRun(['smoke', '--project', 'web'], env);
    dashboard(false);
    await runRun(['smoke', '--project', 'web', '--budget', '5m'], env);
    expect(lastSpawn().args).toEqual([]);
    await runRun(['smoke', '--project', 'web'], env);
    expect(lastSpawn().args).toEqual(['a.spec.ts:3', 'b.spec.ts:9']);
  });

  it('runs all of the suite in a shard without a dashboard, kept resolutions or not, and still reports the shard', async () => {
    dashboard(true);
    await runRun(['smoke', '--project', 'web'], env);
    await runRun(['smoke', '--project', 'web', '--shard', '1/2'], env);
    dashboard(false);
    // The other shard may have a newer split than one kept here.
    await runRun(['smoke', '--project', 'web', '--shard', '1/2'], env);
    expect(lastSpawn().args).toEqual([]);
    expect(lastSpawn().env.PIWI_SHARD).toBe('1/2');
  });

  it('stops with exit 2 under --strict, cache or not', async () => {
    dashboard(true);
    await runRun(['smoke', '--project', 'web'], env);
    vi.mocked(spawn).mockClear();

    dashboard(false);
    expect(await runRun(['smoke', '--project', 'web', '--strict'], env)).toBe(2);
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    ['a project the dashboard does not know', ['smoke', '--project', 'other'], 'No project named "other"'],
    ['a selection the dashboard does not have', ['smoek', '--project', 'web'], 'the dashboard answered 404'],
  ])('stops with exit 2 for %s, kept resolution or not', async (_case, argv, message) => {
    dashboard(true);
    expect(await runRun(argv, env)).toBe(2);
    expect(spawn).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(message));
  });

  it('gives the run the dashboard and the project of its own flags, and the environment', async () => {
    dashboard(true);
    const flags = ['--server-url', 'https://dash.example', '--api-key', 'other', '--project', 'web'];
    await runRun(['smoke', ...flags, '--environment', 'staging'], { PIWI_API_KEY: 'k' });
    expect(lastSpawn().env).toMatchObject({
      PIWI_DASHBOARD_URL: 'https://dash.example',
      PIWI_API_KEY: 'other',
      PIWI_PROJECT_NAME: 'web',
      PIWI_ENVIRONMENT: 'staging',
    });
  });


  it('tells the reporter which shard the run is, and gives Playwright no --shard of its own', async () => {
    dashboard(true);
    expect(await runRun(['smoke', '--project', 'web', '--shard', '2/4'], env)).toBe(0);
    const { args, env: childEnv } = lastSpawn();
    expect(childEnv.PIWI_SHARD).toBe('2/4');
    expect(args.some((arg) => arg.startsWith('--shard'))).toBe(false);
  });

  it('sets no shard for a run that is not sharded', async () => {
    dashboard(true);
    await runRun(['smoke', '--project', 'web'], env);
    expect(lastSpawn().env.PIWI_SHARD).toBeUndefined();
  });

  it('impact sends every changed file, and the changed base lines of modified files', async () => {
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { stdio: 'pipe' })
        .toString()
        .trim();
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(
      'cart.ts',
      'export function total(items) {\n  let sum = 0;\n  for (const i of items) sum += i;\n  return sum;\n}\n',
    );
    fs.writeFileSync('old-name.ts', 'export const a = 1;\n');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    const base = git('rev-parse', 'HEAD:cart.ts');
    fs.writeFileSync(
      'cart.ts',
      'export function total(items) {\n  let sum = 0;\n  for (const i of items) sum += i * 2;\n  return sum;\n}\n',
    );
    git('mv', 'old-name.ts', 'new-name.ts');

    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/api/projects/menu')) {
          return new Response(JSON.stringify({ items: [{ id: 7, name: 'Web' }] }), { status: 200 });
        }
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({
            ...RESOLUTION,
            key: 'impact',
            impact: { changedFiles: 3, mappedFiles: 1, widened: false, unmappedSourceFiles: [], lineLevelFiles: 1 },
          }),
          { status: 200 },
        );
      }),
    );
    // A git config that renames the diff's path prefixes changes no path.
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'diff.mnemonicPrefix');
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'true');
    try {
      expect(await runRun(['impact', '--base', 'HEAD', '--project', 'web'], env)).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
    expect((bodies[0]!.changedFiles as string[]).sort()).toEqual(['cart.ts', 'new-name.ts', 'old-name.ts']);
    expect(bodies[0]!.changes).toEqual([{ filePath: 'cart.ts', blob: base, lines: [[3, 3]] }]);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('1 file(s) narrowed by line coverage'));
  });

  it.each([
    ['no test is impacted', { count: 0, widened: false }, '--pass-with-no-tests --grep-invert .'],
    ['some are', { count: 2, widened: false }, 'a.spec.ts:3 b.spec.ts:9'],
    ['the change widened to the whole suite', { count: 2, widened: true }, ''],
  ])('select impact prints the Playwright arguments when %s', async (_case, { count, widened }, printed) => {
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    fs.writeFileSync('README.md', 'one\n');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    fs.writeFileSync('README.md', 'two\n');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/api/projects/menu')) {
          return new Response(JSON.stringify({ items: [{ id: 7, name: 'Web' }] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            ...RESOLUTION,
            key: 'impact',
            estimate: { count, totalDurationMs: null },
            materialization: count === 0 ? { format: 'args', args: [], command: '' } : RESOLUTION.materialization,
            impact: { changedFiles: 1, mappedFiles: 0, widened, unmappedSourceFiles: [] },
          }),
          { status: 200 },
        );
      }),
    );
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await runSelect(['impact', '--base', 'HEAD', '--project', 'web'], env)).toBe(0);
    // Composed as `playwright test $(piwi select impact …)`, an empty line runs the whole suite.
    expect(stdout).toHaveBeenCalledWith(printed);
  });

  it('select prints arguments with a space or a shell character double-quoted, as xargs reads them', async () => {
    const args = ['a.spec.ts:3', '--grep', '(^| )adds to cart$'];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/api/projects/menu')
          ? Response.json({ items: [{ id: 7, name: 'Web' }] })
          : Response.json({ ...RESOLUTION, materialization: { format: 'grep', args, command: '' } }),
      ),
    );
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await runSelect(['smoke', '--project', 'web', '--format', 'grep'], env)).toBe(0);
    expect(stdout).toHaveBeenCalledWith('a.spec.ts:3 --grep "(^| )adds to cart$"');
    const read = execFileSync('xargs', ['-n1', 'printf', '%s\\n'], { input: String(stdout.mock.calls[0]![0]) });
    expect(read.toString().trimEnd().split('\n')).toEqual(args);
  });

  it('impact runs the whole suite in a shard when the base cannot be had, unless --strict', async () => {
    execFileSync('git', ['init', '-q'], { stdio: 'pipe' });
    dashboard(true);
    const argv = ['impact', '--base', 'origin/main', '--project', 'web', '--shard', '2/3'];
    expect(await runRun(argv, env)).toBe(0);
    expect(lastSpawn().args).toEqual([]);
    expect(lastSpawn().env.PIWI_SHARD).toBe('2/3');
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('running the full suite (all of it, not shard 2/3'));
    expect(await runRun([...argv, '--strict'], env)).toBe(2);
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
  });
});

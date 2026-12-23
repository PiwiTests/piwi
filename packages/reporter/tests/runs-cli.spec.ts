import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RUNS_API,
  loadRunsModule,
  npxRunsArgs,
  npxScript,
  reporterPackage,
  runRuns,
  shown,
} from '../src/cli/runs.js';

const folders: string[] = [];

/** A project folder outside the repository, so nothing resolves the workspace's packages from it. */
function projectOutsideRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-runs-cli-'));
  folders.push(dir);
  fs.writeFileSync(path.join(dir, 'package.json'), '{}');
  return dir;
}

/** A project outside the repository whose `@piwitests/server` exports `./runs` as `source`, or nothing. */
function projectWithServer(source: string | null): string {
  const dir = projectOutsideRepo();
  const pkg = path.join(dir, 'node_modules', '@piwitests', 'server');
  fs.mkdirSync(pkg, { recursive: true });
  const exports = source === null ? { './package.json': './package.json' } : { './runs': './runs.cjs' };
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@piwitests/server', exports }));
  if (source !== null) fs.writeFileSync(path.join(pkg, 'runs.cjs'), source);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of folders.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('loadRunsModule', () => {
  it('finds nothing in a project without @piwitests/server, or with one that has no runs module', () => {
    expect(loadRunsModule(projectOutsideRepo())).toBeNull();
    expect(loadRunsModule(projectWithServer(null))).toBeNull();
  });

  it('loads the runs module of the API it calls, and refuses another', () => {
    const module = loadRunsModule(projectWithServer(`exports.RUNS_API = ${RUNS_API}; exports.runs = async () => 3;`));
    expect(module?.RUNS_API).toBe(RUNS_API);
    expect(() => loadRunsModule(projectWithServer('exports.RUNS_API = 99; exports.runs = async () => 0;'))).toThrow(
      `the installed @piwitests/server speaks API 99, not ${RUNS_API}`,
    );
  });

  it('lets an error of the installed module through', () => {
    expect(() => loadRunsModule(projectWithServer('throw new Error("broken module");'))).toThrow('broken module');
  });
});

const entry = path.join(import.meta.dirname, '..', 'dist', 'index.js');
describe.skipIf(!fs.existsSync(entry))('runRuns', () => {
  /** The exit code of `piwi runs` in `cwd`, with no terminal, and what it printed on stderr. */
  async function runIn(cwd: string): Promise<{ code: number; stderr: string }> {
    vi.restoreAllMocks();
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { stdin } = process;
    const isTTY = Object.getOwnPropertyDescriptor(stdin, 'isTTY');
    Object.defineProperty(stdin, 'isTTY', { value: false, configurable: true });
    try {
      return { code: await runRuns([]), stderr: err.mock.calls.flat().join('\n') };
    } finally {
      if (isTTY) Object.defineProperty(stdin, 'isTTY', isTTY);
      else delete (stdin as { isTTY?: boolean }).isTTY;
    }
  }

  it('exits with the run’s own code', async () => {
    const dir = projectWithServer(`exports.RUNS_API = ${RUNS_API}; exports.runs = async () => 1;`);
    expect(await runIn(dir)).toEqual({ code: 1, stderr: '' });
  });

  it('exits with 2 when it ran nothing: the server not installed, of another API, or an error of its own', async () => {
    expect((await runIn(projectOutsideRepo())).code).toBe(2);
    const other = await runIn(projectWithServer('exports.RUNS_API = 99; exports.runs = async () => 0;'));
    expect(other).toMatchObject({ code: 2, stderr: expect.stringMatching(/^piwi runs: the installed/) });
    const broken = `exports.RUNS_API = ${RUNS_API}; exports.runs = async () => { throw new Error('no display'); };`;
    expect(await runIn(projectWithServer(broken))).toEqual({ code: 2, stderr: 'piwi runs: no display' });
  });
});

describe('npxRunsArgs', () => {
  it('fetches the server at the reporter’s version and hands it the reporter’s entry file', () => {
    expect(npxRunsArgs('1.2.3', '/r/dist/index.js', ['--project', 'chromium'])).toEqual([
      '--yes',
      '@piwitests/server@1.2.3',
      'runs',
      '--reporter-entry',
      '/r/dist/index.js',
      '--project',
      'chromium',
    ]);
    expect(npxRunsArgs('0.0.0', '/r/dist/index.js', [])[1]).toBe('@piwitests/server');
  });
});

describe('reporterPackage', () => {
  it('names this package’s entry file, which a config copy loads by path', () => {
    const own = reporterPackage(path.join(import.meta.dirname, '..', 'src', 'cli'));
    expect(own.entry).toBe(path.join(path.resolve(import.meta.dirname, '..'), 'dist', 'index.js'));
    expect(own.version).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe('shown', () => {
  it('quotes a word for a POSIX shell, escaping what it would expand', () => {
    expect(shown('--grep', 'linux')).toBe('--grep');
    expect(shown('checkout$', 'linux')).toBe('"checkout\\$"');
    expect(shown('C:\\a b', 'linux')).toBe('"C:\\\\a b"');
  });

  it('quotes a word for PowerShell and cmd as it is, a Windows path left whole', () => {
    expect(shown('C:\\Users\\me\\dist\\index.js', 'win32')).toBe('C:\\Users\\me\\dist\\index.js');
    expect(shown('checkout$', 'win32')).toBe('"checkout$"');
    expect(shown('a\\.b c', 'win32')).toBe('"a\\.b c"');
  });
});

describe('npxScript', () => {
  it('runs npx through the npm running the command, else the one beside Node', () => {
    const npm = path.join('/opt', 'npm', 'bin', 'npm-cli.js');
    const node = path.join('/opt', 'node', 'bin', 'node');
    const beside = path.join('/opt', 'node', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js');
    expect(npxScript({ npm_execpath: npm }, node, () => true)).toBe(path.join('/opt', 'npm', 'bin', 'npx-cli.js'));
    expect(npxScript({}, node, (file) => file === beside)).toBe(beside);
    expect(npxScript({}, node, () => false)).toBeNull();
  });
});

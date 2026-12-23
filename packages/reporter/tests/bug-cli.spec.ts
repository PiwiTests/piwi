import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseBugArgs, runBug } from '../src/cli/bug.js';
import { runCodegen } from '../src/cli/codegen.js';
import { wireHeaders } from '../src/internal/transport/wire-check.js';

const SPEC = {
  code: "import { test, expect } from '@playwright/test';\n\ntest('bug: coupon', async ({ page }) => {\n  test.fail();\n});\n",
  path: 'tests/bugs/coupon.spec.ts',
  warnings: [],
};

const NO_DESKTOP = { PIWI_DESKTOP_CONFIG: '/nonexistent/desktop.json' };

/** A folder holding a `.env` with `text`. */
function dotEnvFolder(text: string): string {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-bug-env-'));
  fs.writeFileSync(path.join(folder, '.env'), text);
  return folder;
}

describe('parseBugArgs', () => {
  it('reads the id, the flags and the env fallbacks', () => {
    expect(
      parseBugArgs(['#37', '--write'], { PIWI_DASHBOARD_URL: 'https://dash.example/', PIWI_API_KEY: 'k' }),
    ).toEqual({
      id: 37,
      write: true,
      out: null,
      run: true,
      force: false,
      mode: 'commit',
      serverUrl: 'https://dash.example',
      apiKey: 'k',
      runEnv: {},
    });
    expect(
      parseBugArgs(['37', '--out', 'a.spec.ts', '--no-run', '--run-mode'], { PIWI_DASHBOARD_URL: 'x' }),
    ).toMatchObject({ write: true, out: 'a.spec.ts', run: false, mode: 'run' });
  });

  it('needs an id and a dashboard', () => {
    expect(() => parseBugArgs([], { PIWI_DASHBOARD_URL: 'x' })).toThrow(/No bug report id/);
    expect(() => parseBugArgs(['abc'], { PIWI_DASHBOARD_URL: 'x' })).toThrow(/No bug report id/);
    expect(() => parseBugArgs(['37'], NO_DESKTOP)).toThrow(/No dashboard/);
  });

  it('reads the connection from the .env of the folders it is given', () => {
    const folder = dotEnvFolder('PIWI_DASHBOARD_URL=https://dash.example/\nPIWI_API_KEY=pd_workspace\n');
    try {
      expect(parseBugArgs(['37'], NO_DESKTOP, [folder])).toMatchObject({
        serverUrl: 'https://dash.example',
        apiKey: 'pd_workspace',
      });
      expect(parseBugArgs(['37', '--server-url', 'https://flag.example'], NO_DESKTOP, [folder])).toMatchObject({
        serverUrl: 'https://flag.example',
        apiKey: null,
      });
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it('never sends the key exported in the environment to a URL the .env names', () => {
    const folder = dotEnvFolder('PIWI_DASHBOARD_URL=https://dash.example\n');
    try {
      expect(parseBugArgs(['37'], { ...NO_DESKTOP, PIWI_API_KEY: 'pd_mine' }, [folder])).toMatchObject({
        serverUrl: 'https://dash.example',
        apiKey: null,
      });
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe('runBug', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-bug-'));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('prints the spec to commit, asked of the dashboard with the key', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(SPEC), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    expect(await runBug(['37'], { PIWI_DASHBOARD_URL: 'https://dash.example', PIWI_API_KEY: 'k' })).toBe(0);
    expect(write).toHaveBeenCalledWith(SPEC.code);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://dash.example/api/bug-reports/37/spec?mode=commit');
    expect(init.headers).toEqual({ ...wireHeaders(), 'X-API-Key': 'k' });
  });

  it("asks the dashboard the working directory's .env names, with its key", async () => {
    fs.writeFileSync(path.join(dir, '.env'), 'PIWI_DASHBOARD_URL=https://dash.example\nPIWI_API_KEY=pd_workspace\n');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(SPEC), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    expect(await runBug(['37'], NO_DESKTOP, dir)).toBe(0);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://dash.example/api/bug-reports/37/spec?mode=commit');
    expect(init.headers).toEqual({ ...wireHeaders(), 'X-API-Key': 'pd_workspace' });
  });

  it('reads the .env of the repository root when run from a folder below it', async () => {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    fs.writeFileSync(path.join(dir, '.env'), 'PIWI_DASHBOARD_URL=https://root.example\nPIWI_API_KEY=pd_root\n');
    const below = path.join(dir, 'packages', 'shop');
    fs.mkdirSync(below, { recursive: true });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(SPEC), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    expect(await runBug(['37'], NO_DESKTOP, below)).toBe(0);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://root.example/api/bug-reports/37/spec?mode=commit');
    expect(init.headers).toEqual({ ...wireHeaders(), 'X-API-Key': 'pd_root' });
  });

  it('writes it without running it, and keeps an existing file without --force', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(SPEC), { status: 200 })),
    );
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const out = path.join(dir, 'tests', 'bugs', 'coupon.spec.ts');
    const env = { PIWI_DASHBOARD_URL: 'https://dash.example' };
    expect(await runBug(['37', '--out', out, '--no-run'], env)).toBe(0);
    expect(fs.readFileSync(out, 'utf-8')).toBe(SPEC.code);
    fs.writeFileSync(out, 'mine');
    expect(await runBug(['37', '--out', out, '--no-run'], env)).toBe(2);
    expect(fs.readFileSync(out, 'utf-8')).toBe('mine');
  });

  it.skipIf(process.platform === 'win32')(
    'exits 2, not "the bug may be fixed", when a signal stops Playwright',
    async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(JSON.stringify(SPEC), { status: 200 })),
      );
      const cli = path.join(dir, 'node_modules', 'playwright');
      fs.mkdirSync(cli, { recursive: true });
      fs.writeFileSync(
        path.join(cli, 'package.json'),
        JSON.stringify({ name: 'playwright', bin: { playwright: 'cli.js' } }),
      );
      fs.writeFileSync(
        path.join(cli, 'cli.js'),
        "process.kill(process.pid, 'SIGTERM');\nsetTimeout(() => {}, 10000);\n",
      );
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const out = path.join(dir, 'tests', 'bugs', 'coupon.spec.ts');
      expect(await runBug(['37', '--out', out], { PIWI_DASHBOARD_URL: 'https://dash.example' }, dir)).toBe(2);
      const said = errors.mock.calls.map((call) => String(call[0])).join('\n');
      expect(said).toContain('piwi bug: Playwright was stopped by SIGTERM');
      expect(said).not.toContain('may be fixed');
    },
  );

  it('--write puts the spec in the bugs folder from the repository root, whatever the working directory', async () => {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    const web = path.join(dir, 'apps', 'web');
    fs.mkdirSync(web, { recursive: true });
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ ...SPEC, path: 'apps/web/tests/bugs/coupon.spec.ts' }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await runBug(['37', '--write', '--no-run'], { PIWI_DASHBOARD_URL: 'https://dash.example' }, web)).toBe(0);
    expect(fs.readFileSync(path.join(web, 'tests', 'bugs', 'coupon.spec.ts'), 'utf-8')).toBe(SPEC.code);
    expect(fs.existsSync(path.join(web, 'apps'))).toBe(false);
    expect(String(error.mock.calls[error.mock.calls.length - 1]?.[0])).toBe(
      'piwi bug: wrote tests/bugs/coupon.spec.ts',
    );
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe(
      'https://dash.example/api/bug-reports/37/spec?mode=commit',
    );
  });

  it('--out asks for the test import of its own folder, relative to the repository root', async () => {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    const web = path.join(dir, 'apps', 'web');
    fs.mkdirSync(web, { recursive: true });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(SPEC), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const env = { PIWI_DASHBOARD_URL: 'https://dash.example' };
    expect(await runBug(['37', '--out', 'e2e/repro/coupon.spec.ts', '--no-run'], env, web)).toBe(0);
    expect(fs.existsSync(path.join(web, 'e2e', 'repro', 'coupon.spec.ts'))).toBe(true);
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe(
      'https://dash.example/api/bug-reports/37/spec?mode=commit&specDir=apps%2Fweb%2Fe2e%2Frepro',
    );
  });

  it('--write refuses a file the dashboard names outside the repository, or that is not a spec', async () => {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    const repo = fs.realpathSync(dir);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const env = { PIWI_DASHBOARD_URL: 'https://dash.example' };
    for (const named of ['../outside/owned.spec.ts', path.join(os.tmpdir(), 'owned.spec.ts'), '.husky/pre-commit']) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(JSON.stringify({ ...SPEC, path: named }), { status: 200 })),
      );
      expect(await runBug(['37', '--write', '--no-run'], env, dir)).toBe(2);
      expect(String(error.mock.calls[error.mock.calls.length - 1]?.[0])).toContain('pass --out <file>');
    }
    expect(fs.existsSync(path.join(repo, '..', 'outside'))).toBe(false);
    expect(fs.existsSync(path.join(os.tmpdir(), 'owned.spec.ts'))).toBe(false);
    expect(fs.existsSync(path.join(repo, '.husky'))).toBe(false);
  });

  it('--write outside a repository reads the bugs folder from the working directory', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(SPEC), { status: 200 })),
    );
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await runBug(['37', '--write', '--no-run'], { PIWI_DASHBOARD_URL: 'https://dash.example' }, dir)).toBe(0);
    expect(fs.existsSync(path.join(dir, 'tests', 'bugs', 'coupon.spec.ts'))).toBe(true);
    expect(String(error.mock.calls[0]?.[0])).toContain('not in a git repository');
  });

  it('names a refused key on 401 and the reason the dashboard gives on 403', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"message":"Unauthorized"}', { status: 401 })),
    );
    expect(await runBug(['37'], { PIWI_DASHBOARD_URL: 'https://dash.example' })).toBe(2);
    expect(String(error.mock.calls[0]?.[0])).toContain(
      'the dashboard answered 401: Unauthorized (pass --api-key or set PIWI_API_KEY)',
    );

    const reason = 'With authentication off, this dashboard answers only on its local addresses';
    const plain = { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8' } };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(reason, plain)),
    );
    expect(await runBug(['37'], { PIWI_DASHBOARD_URL: 'https://dash.example' })).toBe(2);
    expect(String(error.mock.calls[1]?.[0])).toContain(`the dashboard answered 403: ${reason}`);
    expect(String(error.mock.calls[1]?.[0])).not.toContain('API key');
  });

  it('fails on a report the dashboard does not have', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 404 })),
    );
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await runBug(['99'], { PIWI_DASHBOARD_URL: 'https://dash.example' })).toBe(2);
    expect(String(error.mock.calls[0]?.[0])).toContain('no bug report #99');
  });
});

describe('codegen bug:<id>', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders the steps of a bug report from the dashboard', async () => {
    const report = {
      title: 'Coupon not applied',
      steps: {
        v: 1,
        title: null,
        origin: 'https://staging.acme.test',
        recordedAt: 0,
        note: null,
        steps: [{ action: 'goto', target: null, value: '/cart', redacted: false, pageUrl: '/cart', timestamp: 0 }],
      },
    };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(report), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    expect(await runCodegen(['bug:12', '--offline'], { PIWI_DASHBOARD_URL: 'https://dash.example' })).toBe(0);
    expect((fetchMock.mock.calls[0] as unknown[] | undefined)?.[0]).toBe('https://dash.example/api/bug-reports/12');
    expect(String(write.mock.calls[0]?.[0])).toContain("test('Coupon not applied'");
    expect(String(write.mock.calls[0]?.[0])).toContain("await page.goto('/cart');");
  });

  it("reads the report from the dashboard the working directory's .env names, with its key", async () => {
    const folder = dotEnvFolder('PIWI_DASHBOARD_URL=https://dash.example\nPIWI_API_KEY=pd_workspace\n');
    const report = {
      title: 'Coupon not applied',
      steps: { v: 1, title: null, origin: null, recordedAt: 0, steps: [] },
    };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(report), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await runCodegen(['bug:12', '--offline'], NO_DESKTOP, folder);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe('https://dash.example/api/bug-reports/12');
      expect(init.headers).toEqual({ ...wireHeaders(), 'X-API-Key': 'pd_workspace' });
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it('exits 2 with no dashboard in the flags, the environment or the .env', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-bug-env-'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await runCodegen(['bug:12'], NO_DESKTOP, folder)).toBe(2);
      expect(String(error.mock.calls[0]?.[0])).toMatch(/bug:<id> reads the report from the dashboard/);
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });
});

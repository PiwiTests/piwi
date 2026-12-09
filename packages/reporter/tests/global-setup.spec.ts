import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createGlobalSetup } from '../src/public/global-setup.js';
import { relayRunLog } from '../src/internal/support/run-log.js';
import { checkedInRun } from '../src/internal/support/base-url-check.js';
import type * as RunLog from '../src/internal/support/run-log.js';
import { PiwiDashboardReporter } from '../src/public/reporter.js';
import {
  getSetupFilePath,
  peekSetupFailure,
  peekSetupReadOnly,
  peekSetupRefusedForQuota,
  readSetupInfo,
} from '../src/internal/support/setup-file.js';
import {
  ariaSampleIdentity,
  clearAriaSampleFile,
  loadAriaSampleSet,
  resetAriaSampleCache,
} from '../src/internal/support/aria-sampling.js';
import { dashboardWireHeader, WIRE_HEADER } from '@piwitests/core/wire-version';

vi.mock('../src/internal/support/run-log.js', async (importOriginal) => {
  const actual = await importOriginal<typeof RunLog>();
  return { ...actual, relayRunLog: vi.fn(actual.relayRunLog) };
});

interface RecordedReq {
  method: string;
  url: string;
  body: string;
}

function startServer(
  handler: (req: RecordedReq, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; url: string; requests: RecordedReq[] }> {
  const requests: RecordedReq[] = [];
  const server = http.createServer((req, res) => {
    // A fake dashboard answers as one of this wire version does.
    res.setHeader(WIRE_HEADER, dashboardWireHeader());
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const rec: RecordedReq = { method: req.method ?? 'GET', url: req.url ?? '/', body };
      requests.push(rec);
      handler(rec, res);
    });
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') return reject(new Error('no addr'));
      resolve({ server, url: `http://127.0.0.1:${addr.port}`, requests });
    });
  });
}

function jsonRes(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
}

const PIWI_REPORTER_ENTRY: [string, Record<string, unknown>] = ['@piwitests/reporter', {}];

const READ_ONLY_LINE =
  "[Piwi Dashboard] The dashboard is read-only, so it takes no results for now. The tests and the run's exit code are not affected.";

/** Delete a project's setup file if the test didn't consume it via readSetupInfo. */
function cleanupSetupFile(projectName: string): void {
  const p = getSetupFilePath(projectName);
  if (fs.existsSync(p)) fs.unlinkSync(p);
}

describe('createGlobalSetup', () => {
  const cleanupNames: string[] = [];
  afterEach(() => {
    for (const name of cleanupNames.splice(0)) {
      cleanupSetupFile(name);
      clearAriaSampleFile(name);
    }
    resetAriaSampleCache();
  });

  it('fetches the green ARIA sample set at run start and stashes it for the workers', async () => {
    const { server, url } = await startServer((req, res) => {
      if (req.url === '/api/test-runs/setup') return jsonRes(res, 200, { runId: 5, setupToken: 't' });
      if (req.url === '/api/projects/menu') return jsonRes(res, 200, { items: [{ id: 9, name: 'sampling-project' }] });
      if (req.url === '/api/projects/9/aria-sampling')
        return jsonRes(res, 200, { tests: [{ filePath: 'tests/a.spec.ts', title: 'due for a sample' }] });
      return jsonRes(res, 404, {});
    });
    cleanupNames.push('sampling-project');
    process.env.PIWI_PROJECT_NAME = 'sampling-project';
    try {
      const setupFn = createGlobalSetup({ serverUrl: url, projectName: 'sampling-project' });
      await setupFn({ reporter: [PIWI_REPORTER_ENTRY] });

      resetAriaSampleCache();
      const set = loadAriaSampleSet('sampling-project');
      expect(set).not.toBeNull();
      expect(set!.has(ariaSampleIdentity('tests/a.spec.ts', 'due for a sample'))).toBe(true);
    } finally {
      delete process.env.PIWI_PROJECT_NAME;
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('leaves no sample set when the server predates the aria-sampling endpoint', async () => {
    const { server, url } = await startServer((req, res) => {
      if (req.url === '/api/test-runs/setup') return jsonRes(res, 200, { runId: 5, setupToken: 't' });
      if (req.url === '/api/projects/menu') return jsonRes(res, 200, { items: [{ id: 9, name: 'old-server' }] });
      return jsonRes(res, 404, {}); // aria-sampling unknown on an old server
    });
    cleanupNames.push('old-server');
    try {
      const setupFn = createGlobalSetup({ serverUrl: url, projectName: 'old-server' });
      await setupFn({ reporter: [PIWI_REPORTER_ENTRY] });

      resetAriaSampleCache();
      expect(loadAriaSampleSet('old-server')).toBeNull();
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('registers no run when streaming is off, while still fetching the sample set', async () => {
    const { server, url, requests } = await startServer((req, res) => {
      if (req.url === '/api/projects/menu') return jsonRes(res, 200, { items: [{ id: 9, name: 'batch-only' }] });
      if (req.url === '/api/projects/9/aria-sampling') return jsonRes(res, 200, { tests: [] });
      return jsonRes(res, 200, { runId: 5, setupToken: 't' });
    });
    cleanupNames.push('batch-only');
    try {
      const setupFn = createGlobalSetup({ serverUrl: url, projectName: 'batch-only', streaming: false });
      await setupFn({ reporter: [PIWI_REPORTER_ENTRY] });

      // The run is created by the batch upload at the end; one registered here would wait for a stream that never comes.
      expect(requests.map((r) => r.url)).not.toContain('/api/test-runs/setup');
      expect(requests.map((r) => r.url)).toContain('/api/projects/9/aria-sampling');
      expect(fs.existsSync(getSetupFilePath('batch-only'))).toBe(false);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('does not fetch the sample set when sampleAriaOnPass is off', async () => {
    const { server, url, requests } = await startServer((_req, res) =>
      jsonRes(res, 200, { runId: 5, setupToken: 't' }),
    );
    cleanupNames.push('sampling-off');
    try {
      const setupFn = createGlobalSetup({ serverUrl: url, projectName: 'sampling-off', sampleAriaOnPass: false });
      await setupFn({ reporter: [PIWI_REPORTER_ENTRY] });
      expect(requests.some((r) => r.url.includes('aria-sampling') || r.url.includes('/menu'))).toBe(false);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("uploads the instrumentation manifest of every project's base URL", async () => {
    const instrumented = (pattern: string) =>
      startServer((req, res) => {
        if (req.url === '/__piwi/manifest') return jsonRes(res, 200, { routes: [{ method: 'GET', pattern }] });
        res.writeHead(200, { 'X-Piwi-Logs': 'H4sIAAAAAAAAA4uOBQApu0wNAgAAAA==' });
        res.end('<!doctype html>');
      });
    const shop = await instrumented('/cart');
    const admin = await instrumented('/users');
    const { server, url, requests } = await startServer((req, res) => {
      if (req.url === '/api/test-runs/setup') return jsonRes(res, 200, { runId: 5, setupToken: 't' });
      if (req.url === '/api/projects/menu') return jsonRes(res, 200, { items: [{ id: 9, name: 'two-apps' }] });
      return jsonRes(res, 200, {});
    });
    cleanupNames.push('two-apps');
    try {
      const setupFn = createGlobalSetup({ serverUrl: url, projectName: 'two-apps', sampleAriaOnPass: false });
      await setupFn({
        reporter: [PIWI_REPORTER_ENTRY],
        projects: [{ use: { baseURL: shop.url } }, { use: { baseURL: admin.url } }, { use: { baseURL: shop.url } }],
      });

      const uploads = requests.filter((r) => r.url === '/api/projects/9/surface/manifest');
      const patterns = uploads.map((r) => JSON.parse(r.body).manifest.routes[0].pattern).sort();
      expect(patterns).toEqual(['/cart', '/users']);
    } finally {
      await Promise.all([server, shop.server, admin.server].map((s) => new Promise<void>((r) => s.close(() => r()))));
    }
  });

  it('registers the run and writes the setup file for the reporter to pick up', async () => {
    const { server, url, requests } = await startServer((_req, res) =>
      jsonRes(res, 200, { runId: 42, setupToken: 'tok-abc' }),
    );
    cleanupNames.push('global-setup-register');
    try {
      const setupFn = createGlobalSetup({ serverUrl: url, projectName: 'global-setup-register' });
      await setupFn({ reporter: [PIWI_REPORTER_ENTRY] });

      expect(requests.filter((r) => r.url === '/api/test-runs/setup')).toHaveLength(1);
      expect(requests[0]!.method).toBe('POST');
      expect(requests[0]!.url).toBe('/api/test-runs/setup');
      const body = JSON.parse(requests[0]!.body);
      expect(body.projectName).toBe('global-setup-register');

      const info = readSetupInfo('global-setup-register');
      // An instance that names no page for the run: the run's page under the address the reporter reached.
      expect(info).toEqual({
        runId: 42,
        setupToken: 'tok-abc',
        projectName: 'global-setup-register',
        runUrl: `${url}/test-runs/42`,
      });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("keeps a CI run's registration and its live view key when the workers' log relay cannot start", async () => {
    const key = `pdl_${'k'.repeat(43)}`;
    const { server, url } = await startServer((_req, res) =>
      jsonRes(res, 200, { runId: 43, setupToken: 'tok', liveView: { key } }),
    );
    const projectName = 'global-setup-relay-fails';
    cleanupNames.push(projectName);
    vi.mocked(relayRunLog).mockImplementationOnce(() => {
      throw new Error('EPERM: operation not permitted');
    });
    vi.stubEnv('CI', 'true');
    try {
      await createGlobalSetup({ serverUrl: url, projectName })({ reporter: [PIWI_REPORTER_ENTRY] });
      expect(relayRunLog).toHaveBeenCalled();
      expect(readSetupInfo(projectName)).toMatchObject({ runId: 43, setupToken: 'tok', liveViewKey: key });
      expect(peekSetupFailure(projectName)).toBeNull();
    } finally {
      vi.unstubAllEnvs();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('leaves no registration behind when the run stops before its tests', async () => {
    const { server, url } = await startServer((_req, res) => jsonRes(res, 200, { runId: 9, setupToken: 't' }));
    const projectName = 'global-setup-stopped';
    cleanupNames.push(projectName);
    try {
      await createGlobalSetup({ serverUrl: url, projectName })({ reporter: [PIWI_REPORTER_ENTRY] });
      expect(fs.existsSync(getSetupFilePath(projectName))).toBe(true);
      // A spec that does not load: Playwright ends the run without calling `onBegin`.
      const reporter = new PiwiDashboardReporter({
        serverUrl: url,
        projectName,
        uploadReport: false,
        uploadTraces: false,
      });
      await reporter.onEnd({ status: 'failed' } as any);
      expect(fs.existsSync(getSetupFilePath(projectName))).toBe(false);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  describe('the shard identity and the origin in the setup call', () => {
    async function setupBody(
      name: string,
      config: Record<string, unknown>,
      options: Record<string, unknown> = {},
    ): Promise<Record<string, unknown>> {
      const { server, url, requests } = await startServer((_req, res) =>
        jsonRes(res, 200, { runId: 3, setupToken: 't' }),
      );
      cleanupNames.push(name);
      try {
        const setupFn = createGlobalSetup({ serverUrl: url, projectName: name, ...options });
        await setupFn({ reporter: [PIWI_REPORTER_ENTRY], ...config });
        return JSON.parse(requests.find((r) => r.url === '/api/test-runs/setup')!.body);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    }

    // A run on a CI names its branch: the body is read without one unless a test names it.
    beforeEach(() => {
      for (const name of [
        'PIWI_BRANCH',
        'JENKINS_URL',
        'GITHUB_ACTIONS',
        'GITLAB_CI',
        'CIRCLECI',
        'TRAVIS',
        'TF_BUILD',
        'BITBUCKET_BUILD_NUMBER',
      ]) {
        vi.stubEnv(name, undefined);
      }
    });

    afterEach(() => {
      delete process.env.PIWI_SHARD;
      delete process.env.PIWI_ORIGIN;
      vi.unstubAllEnvs();
    });

    it("reports Playwright's own --shard", async () => {
      const body = await setupBody('global-setup-pw-shard', { shard: { current: 2, total: 3 } });
      expect(body.shardIndex).toBe(2);
      expect(body.shardTotal).toBe(3);
    });

    it('reports the shard `piwi run --shard` leaves in PIWI_SHARD', async () => {
      process.env.PIWI_SHARD = '3/4';
      const body = await setupBody('global-setup-env-shard', { shard: null });
      expect(body.shardIndex).toBe(3);
      expect(body.shardTotal).toBe(4);
    });

    it('reports no shard for a run that is not one', async () => {
      const body = await setupBody('global-setup-no-shard', { shard: null });
      expect(body.shardIndex).toBeUndefined();
      expect(body.shardTotal).toBeUndefined();
    });

    it('reports what launched the run, before its /begin sends the rest of its metadata', async () => {
      process.env.PIWI_ORIGIN = 'ci';
      const body = await setupBody('global-setup-origin', { shard: null });
      expect(body.metadata).toEqual({ piwiOrigin: expect.objectContaining({ kind: 'ci' }) });
    });

    it('reports the branch PIWI_BRANCH or the CI names, so the run shows it during its global setup', async () => {
      process.env.PIWI_ORIGIN = 'ci';
      vi.stubEnv('GITHUB_ACTIONS', 'true');
      vi.stubEnv('GITHUB_HEAD_REF', 'feature/login');
      const body = await setupBody('global-setup-branch', { shard: null });
      expect(body.metadata).toEqual({
        piwiOrigin: expect.objectContaining({ kind: 'ci' }),
        scm: { branch: 'feature/login' },
      });

      vi.stubEnv('PIWI_BRANCH', 'release/2.0');
      expect((await setupBody('global-setup-branch-override', { shard: null })).metadata).toMatchObject({
        scm: { branch: 'release/2.0' },
      });
    });

    it('reports no branch with collectScmInfo off', async () => {
      vi.stubEnv('PIWI_BRANCH', 'release/2.0');
      const body = await setupBody('global-setup-no-scm', { shard: null }, { collectScmInfo: false });
      expect(body.metadata).not.toHaveProperty('scm');
    });

    it('reports no branch when neither PIWI_BRANCH nor the CI names one', async () => {
      const body = await setupBody('global-setup-no-branch', { shard: null });
      expect(body.metadata).not.toHaveProperty('scm');
    });

    it('reports no name for the run, which its /begin sends', async () => {
      process.env.PIWI_ORIGIN = 'bisect';
      process.env.PIWI_RUN_REF = 'desktop-2';
      try {
        const body = await setupBody('global-setup-no-run-ref', { shard: null });
        expect(body.metadata).toEqual({ piwiOrigin: { kind: 'bisect' } });
      } finally {
        delete process.env.PIWI_RUN_REF;
      }
    });
  });

  it('does nothing when no serverUrl is configured (and still chains userSetup)', async () => {
    let userSetupCalled = false;
    const setupFn = createGlobalSetup({ projectName: 'global-setup-no-url' }, async () => {
      userSetupCalled = true;
      return 'chained-result';
    });
    const result = await setupFn({ reporter: [PIWI_REPORTER_ENTRY] });
    expect(userSetupCalled).toBe(true);
    expect(result).toBe('chained-result');
  });

  it('respects enabled: false even when serverUrl is set', async () => {
    const { server, url, requests } = await startServer((_req, res) =>
      jsonRes(res, 200, { runId: 1, setupToken: 't' }),
    );
    try {
      const setupFn = createGlobalSetup({ serverUrl: url, projectName: 'global-setup-disabled', enabled: false });
      await setupFn({ reporter: [PIWI_REPORTER_ENTRY] });
      expect(requests).toHaveLength(0);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('does not register when the piwi reporter is absent from the Playwright config', async () => {
    const { server, url, requests } = await startServer((_req, res) =>
      jsonRes(res, 200, { runId: 1, setupToken: 't' }),
    );
    try {
      const setupFn = createGlobalSetup({ serverUrl: url, projectName: 'global-setup-no-reporter' });
      await setupFn({ reporter: [['list', {}]] });
      expect(requests).toHaveLength(0);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("does not take a reporter whose path holds 'piwi' for Piwi's", async () => {
    const { server, url, requests } = await startServer((_req, res) =>
      jsonRes(res, 200, { runId: 1, setupToken: 't' }),
    );
    try {
      const setupFn = createGlobalSetup({ serverUrl: url, projectName: 'global-setup-piwi-path' });
      // The project's own reporter, in a folder named after Piwi, as Playwright hands it: resolved to its path.
      await setupFn({
        configFile: '/home/me/piwi-shop/playwright.config.ts',
        reporter: [['/home/me/piwi-shop/reporters/slack.ts', { channel: '#qa' }]],
      });
      expect(requests).toHaveLength(0);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("finds Piwi's reporter and its options by the path Playwright resolved it to", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-entry-'));
    const pkg = path.join(project, 'node_modules', '@piwitests', 'reporter');
    fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true });
    fs.writeFileSync(
      path.join(pkg, 'package.json'),
      JSON.stringify({ name: '@piwitests/reporter', main: 'dist/index.js' }),
    );
    fs.writeFileSync(path.join(pkg, 'dist', 'index.js'), '');
    const { server, url, requests } = await startServer((_req, res) =>
      jsonRes(res, 200, { runId: 4, setupToken: 't' }),
    );
    cleanupNames.push('global-setup-resolved-entry');
    try {
      await createGlobalSetup()({
        configFile: path.join(project, 'playwright.config.ts'),
        reporter: [
          ['list', null],
          [
            fs.realpathSync(path.join(pkg, 'dist', 'index.js')),
            { serverUrl: url, projectName: 'global-setup-resolved-entry' },
          ],
        ],
      });
      expect(requests.filter((r) => r.url === '/api/test-runs/setup')).toHaveLength(1);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('swallows HTTP failures without throwing, and still chains userSetup', async () => {
    const { server, url } = await startServer((_req, res) => jsonRes(res, 500, { message: 'boom' }));
    cleanupNames.push('global-setup-http-fail');
    try {
      let userSetupCalled = false;
      const setupFn = createGlobalSetup({ serverUrl: url, projectName: 'global-setup-http-fail' }, async () => {
        userSetupCalled = true;
      });
      await expect(setupFn({ reporter: [PIWI_REPORTER_ENTRY] })).resolves.not.toThrow();
      expect(userSetupCalled).toBe(true);
      // The reporter says why the run has no live view.
      expect(peekSetupFailure('global-setup-http-fail')).toBe('Request failed with status 500: boom');
      expect(readSetupInfo('global-setup-http-fail')).toBeNull();
      expect(peekSetupFailure('global-setup-http-fail')).toBeNull();
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('says once that the dashboard refused the run for its storage quota, and leaves that for the reporter', async () => {
    const { server, url, requests } = await startServer((_req, res) =>
      jsonRes(res, 409, {
        statusCode: 409,
        message: 'The storage is past its quota.',
        data: { errorCode: 'STORAGE_QUOTA_EXCEEDED' },
      }),
    );
    cleanupNames.push('global-setup-quota');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let userSetupCalled = false;
      const setupFn = createGlobalSetup({ serverUrl: url, projectName: 'global-setup-quota' }, async () => {
        userSetupCalled = true;
      });
      await setupFn({ reporter: [PIWI_REPORTER_ENTRY] });

      expect(userSetupCalled).toBe(true);
      expect(requests.map((r) => r.url)).toEqual(['/api/test-runs/setup']);
      expect(warn.mock.calls.map(([line]) => line)).toEqual([
        "[Piwi Dashboard] The dashboard refused this run: its storage is past its quota, and past the ceiling at which it refuses new runs. The tests and the run's exit code are not affected, and nothing of this run is sent. A shorter retention on the dashboard frees space, and a higher quota (PIWI_STORAGE_QUOTA_BYTES where the dashboard runs) raises the limit.",
      ]);
      expect(peekSetupRefusedForQuota('global-setup-quota')).toBe(true);
      expect(peekSetupFailure('global-setup-quota')).toBe(
        'Request failed with status 409: The storage is past its quota.',
      );
    } finally {
      warn.mockRestore();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('says once that the dashboard is read-only, sends nothing more, and leaves that for the reporter', async () => {
    const { server, url, requests } = await startServer((_req, res) =>
      jsonRes(res, 409, { statusCode: 409, message: 'Read-only.', data: { errorCode: 'READ_ONLY' } }),
    );
    cleanupNames.push('global-setup-read-only');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let userSetupCalled = false;
      const setupFn = createGlobalSetup({ serverUrl: url, projectName: 'global-setup-read-only' }, async () => {
        userSetupCalled = true;
      });
      await setupFn({ reporter: [PIWI_REPORTER_ENTRY] });

      expect(userSetupCalled).toBe(true);
      expect(requests.map((r) => r.url)).toEqual(['/api/test-runs/setup']);
      expect(warn.mock.calls.map(([line]) => line)).toEqual([READ_ONLY_LINE]);
      expect(peekSetupReadOnly('global-setup-read-only')).toBe(true);
      expect(peekSetupRefusedForQuota('global-setup-read-only')).toBe(false);
      expect(readSetupInfo('global-setup-read-only')).toBeNull();
    } finally {
      warn.mockRestore();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('keeps the run it registered beside the mark when the dashboard turns read-only after /setup', async () => {
    const projectName = 'global-setup-read-only-later';
    const { server, url, requests } = await startServer((req, res) => {
      if (req.url === '/api/test-runs/setup') return jsonRes(res, 200, { runId: 44, setupToken: 'tok-44' });
      if (req.url === '/api/projects/menu') return jsonRes(res, 200, { items: [{ id: 9, name: projectName }] });
      if (req.method === 'PUT') {
        return jsonRes(res, 409, { statusCode: 409, message: 'Read-only.', data: { errorCode: 'READ_ONLY' } });
      }
      return jsonRes(res, 200, {});
    });
    cleanupNames.push(projectName);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-read-only-manifest-'));
    fs.writeFileSync(
      path.join(dir, 'piwi.manifest.json'),
      JSON.stringify({ routes: [{ method: 'GET', pattern: '/' }] }),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const setupFn = createGlobalSetup({ serverUrl: url, projectName, sampleAriaOnPass: false });
      await setupFn({ reporter: [PIWI_REPORTER_ENTRY], configFile: path.join(dir, 'playwright.config.ts') });

      expect(requests.map((r) => r.url)).toEqual([
        '/api/test-runs/setup',
        '/api/projects/menu',
        '/api/projects/9/surface/manifest',
      ]);
      expect(warn.mock.calls.map(([line]) => line)).toEqual([READ_ONLY_LINE]);
      expect(
        info.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('/test-runs/44')),
      ).toHaveLength(1);
      expect(peekSetupReadOnly(projectName)).toBe(true);
      expect(readSetupInfo(projectName)).toMatchObject({ runId: 44, setupToken: 'tok-44', projectName });
    } finally {
      warn.mockRestore();
      info.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('takes a 409 without a code as any other failure to register the run', async () => {
    const { server, url } = await startServer((_req, res) => jsonRes(res, 409, { message: 'Conflict' }));
    cleanupNames.push('global-setup-conflict');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await createGlobalSetup({ serverUrl: url, projectName: 'global-setup-conflict' })({
        reporter: [PIWI_REPORTER_ENTRY],
      });
      expect(warn.mock.calls.map(([line]) => line)).toEqual([
        '[Piwi Dashboard] Could not register global setup: Request failed with status 409: Conflict',
      ]);
      expect(peekSetupRefusedForQuota('global-setup-conflict')).toBe(false);
    } finally {
      warn.mockRestore();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('does not register when Playwright runs in UI mode (still chains userSetup)', async () => {
    const { server, url, requests } = await startServer((_req, res) =>
      jsonRes(res, 200, { runId: 1, setupToken: 't' }),
    );
    const savedArgv = process.argv;
    process.argv = ['node', 'playwright', 'test', '--ui'];
    try {
      let userSetupCalled = false;
      const setupFn = createGlobalSetup({ serverUrl: url, projectName: 'global-setup-ui-mode' }, async () => {
        userSetupCalled = true;
        return 'chained-result';
      });
      const result = await setupFn({ reporter: [PIWI_REPORTER_ENTRY] });
      expect(requests).toHaveLength(0);
      expect(userSetupCalled).toBe(true);
      expect(result).toBe('chained-result');
      expect(readSetupInfo('global-setup-ui-mode')).toBeNull();
    } finally {
      process.argv = savedArgv;
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('does not register when Playwright runs in list mode (still chains userSetup)', async () => {
    const { server, url, requests } = await startServer((_req, res) =>
      jsonRes(res, 200, { runId: 1, setupToken: 't' }),
    );
    const savedArgv = process.argv;
    process.argv = ['node', 'playwright', 'test', '--list'];
    try {
      let userSetupCalled = false;
      const setupFn = createGlobalSetup({ serverUrl: url, projectName: 'global-setup-list-mode' }, async () => {
        userSetupCalled = true;
        return 'chained-result';
      });
      const result = await setupFn({ reporter: [PIWI_REPORTER_ENTRY] });
      expect(requests).toHaveLength(0);
      expect(userSetupCalled).toBe(true);
      expect(result).toBe('chained-result');
      expect(readSetupInfo('global-setup-list-mode')).toBeNull();
    } finally {
      process.argv = savedArgv;
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("registers no run in Playwright's test MCP server, still checking the base URL and chaining userSetup", async () => {
    const { server, url, requests } = await startServer((req, res) =>
      req.url === '/' ? jsonRes(res, 404, {}) : jsonRes(res, 200, { runId: 1, setupToken: 't' }),
    );
    cleanupNames.push('global-setup-mcp');
    const argv = ['node', '/app/node_modules/.bin/playwright', 'run-test-mcp-server'];
    const config = {
      argv,
      version: '1.65.0',
      reporter: [['@piwitests/reporter', { checkBaseUrl: true }]],
      projects: [{ name: 'e2e', use: { baseURL: `${url}/` } }],
    };
    try {
      const setupFn = createGlobalSetup({ serverUrl: url, projectName: 'global-setup-mcp' }, async () => 'chained');
      await expect(setupFn(config)).resolves.toBe('chained');
      expect(requests.map((r) => r.url)).toEqual(['/']);
      expect(readSetupInfo('global-setup-mcp')).toBeNull();
    } finally {
      delete (globalThis as Record<symbol, unknown>)[Symbol.for('piwi.baseUrlCheck.pending')];
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('extracts serverUrl/projectName from an inline reporter entry when no options are passed', async () => {
    const { server, url, requests } = await startServer((_req, res) =>
      jsonRes(res, 200, { runId: 7, setupToken: 'ttt' }),
    );
    cleanupNames.push('global-setup-inline');
    try {
      const setupFn = createGlobalSetup();
      await setupFn({ reporter: [['@piwitests/reporter', { serverUrl: url, projectName: 'global-setup-inline' }]] });

      expect(requests.filter((r) => r.url === '/api/test-runs/setup')).toHaveLength(1);
      const body = JSON.parse(requests[0]!.body);
      expect(body.projectName).toBe('global-setup-inline');
      expect(readSetupInfo('global-setup-inline')?.runId).toBe(7);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  describe('checkBaseUrl', () => {
    /** A port nothing listens on. */
    async function closedPortUrl(): Promise<string> {
      const { server, url } = await startServer(() => {});
      await new Promise<void>((r) => server.close(() => r()));
      return url;
    }

    it('stops the run before registering it when the base URL does not answer', async () => {
      const { server, url, requests } = await startServer((_req, res) =>
        jsonRes(res, 200, { runId: 3, setupToken: 't' }),
      );
      cleanupNames.push('base-url-down');
      const baseURL = await closedPortUrl();
      let userSetupCalled = false;
      try {
        const setupFn = createGlobalSetup({ serverUrl: url, projectName: 'base-url-down', checkBaseUrl: true }, () => {
          userSetupCalled = true;
        });
        const config = { reporter: [PIWI_REPORTER_ENTRY], projects: [{ name: 'chromium', use: { baseURL } }] };
        await expect(setupFn(config)).rejects.toThrow(
          `[Piwi Dashboard] The app under test did not answer, so no test ran:\n  ${baseURL} (chromium): connect ECONNREFUSED`,
        );
        expect(requests).toHaveLength(0);
        expect(readSetupInfo('base-url-down')).toBeNull();
        expect(userSetupCalled).toBe(false);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    }, 20_000);

    /** A config whose setup project's app is down, and whose e2e project, which depends on it, answers at `url`. */
    function withDownSetup(url: string, down: string, more: Record<string, unknown>) {
      return {
        projects: [
          { name: 'setup', use: { baseURL: down } },
          { name: 'e2e', dependencies: ['setup'], use: { baseURL: `${url}/` } },
        ],
        ...more,
      };
    }

    it('checks the top-level projects alone where a Piwi reporter checks their dependencies', async () => {
      const { server, url, requests } = await startServer((req, res) =>
        req.url === '/' ? jsonRes(res, 404, {}) : jsonRes(res, 200, { runId: 8, setupToken: 't' }),
      );
      cleanupNames.push('base-url-top-level');
      const down = await closedPortUrl();
      try {
        const setupFn = createGlobalSetup({ serverUrl: url, projectName: 'base-url-top-level' });
        const entry = ['@piwitests/reporter', { checkBaseUrl: true }];
        await setupFn(withDownSetup(url, down, { version: '1.62.0', reporter: [entry] }));
        // The setup project's base URL, down, is not probed: the run is registered.
        expect(requests[0]!.url).toBe('/');
        expect(requests.map((r) => r.url)).toContain('/api/test-runs/setup');
        // The run's `preprocess` skips what the global setup checked.
        expect([...checkedInRun({})]).toEqual([`${url}/`]);
      } finally {
        delete (globalThis as Record<symbol, unknown>)[Symbol.for('piwi.baseUrlCheck.pending')];
        await new Promise<void>((r) => server.close(() => r()));
      }
    });

    it('checks the dependencies too where no Piwi reporter will', async () => {
      const { server, url, requests } = await startServer((_req, res) => jsonRes(res, 404, {}));
      cleanupNames.push('base-url-whole');
      const down = await closedPortUrl();
      const stops = `${down} (setup): connect ECONNREFUSED`;
      try {
        const on = { serverUrl: url, projectName: 'base-url-whole', checkBaseUrl: true };
        // A Playwright that never calls `preprocess`.
        const floor = withDownSetup(url, down, { version: '1.61.0', reporter: [PIWI_REPORTER_ENTRY] });
        await expect(createGlobalSetup(on)(floor)).rejects.toThrow(stops);
        // No Piwi reporter among the run's (a `--reporter` override), and a Piwi entry with the check off.
        const others = withDownSetup(url, down, { version: '1.65.0', reporter: [['list', {}]] });
        await expect(createGlobalSetup(on)(others)).rejects.toThrow(stops);
        const off = withDownSetup(url, down, {
          version: '1.65.0',
          reporter: [['@piwitests/reporter', { checkBaseUrl: false }]],
        });
        await expect(createGlobalSetup({ serverUrl: url, projectName: 'base-url-whole' })(off)).resolves.toBeUndefined();
        expect(requests.filter((r) => r.url === '/api/test-runs/setup')).toHaveLength(1);
      } finally {
        delete (globalThis as Record<symbol, unknown>)[Symbol.for('piwi.baseUrlCheck.pending')];
        await new Promise<void>((r) => server.close(() => r()));
      }
    }, 60_000);

    it('checks when any Piwi reporter entry turns the check on, not the first alone', async () => {
      const { server, url } = await startServer((_req, res) => jsonRes(res, 200, { runId: 9, setupToken: 't' }));
      cleanupNames.push('base-url-entries');
      const down = await closedPortUrl();
      try {
        const setupFn = createGlobalSetup({ serverUrl: url, projectName: 'base-url-entries' });
        const config = {
          version: '1.65.0',
          reporter: [
            ['@piwitests/reporter', {}],
            ['@piwitests/reporter', { checkBaseUrl: true }],
          ],
          projects: [{ name: 'e2e', use: { baseURL: down } }],
        };
        await expect(setupFn(config)).rejects.toThrow(`${down} (e2e): connect ECONNREFUSED`);
      } finally {
        delete (globalThis as Record<symbol, unknown>)[Symbol.for('piwi.baseUrlCheck.pending')];
        await new Promise<void>((r) => server.close(() => r()));
      }
    }, 20_000);

    it('registers the run as usual when the base URL answers', async () => {
      const { server, url, requests } = await startServer((req, res) =>
        req.url === '/' ? jsonRes(res, 404, {}) : jsonRes(res, 200, { runId: 4, setupToken: 't' }),
      );
      cleanupNames.push('base-url-up');
      try {
        const setupFn = createGlobalSetup({ serverUrl: url, projectName: 'base-url-up', checkBaseUrl: true });
        await setupFn({
          reporter: [PIWI_REPORTER_ENTRY],
          projects: [{ name: 'chromium', use: { baseURL: `${url}/` } }],
        });
        expect(requests.map((r) => r.url)).toContain('/api/test-runs/setup');
        expect(requests[0]!.url).toBe('/');
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    });

    it('says so when a remote browser reaches the base URL from its own network', async () => {
      const { server, url } = await startServer((_req, res) => jsonRes(res, 200, { runId: 6, setupToken: 't' }));
      cleanupNames.push('base-url-remote');
      const logs: string[] = [];
      const spy = vi.spyOn(console, 'log').mockImplementation((msg: string) => void logs.push(msg));
      try {
        const setupFn = createGlobalSetup({ serverUrl: url, projectName: 'base-url-remote', checkBaseUrl: true });
        const connectOptions = { wsEndpoint: 'ws://grid.example.test/' };
        await setupFn({
          reporter: [PIWI_REPORTER_ENTRY],
          projects: [{ name: 'grid', use: { baseURL: `${url}/`, connectOptions } }],
        });
        expect(logs.some((l) => l.startsWith(`[Piwi Dashboard] Base URL answered: ${url}/. The check ran from`))).toBe(
          true,
        );
      } finally {
        spy.mockRestore();
        await new Promise<void>((r) => server.close(() => r()));
      }
    });

    it('rules out a project the file filters leave empty only where no setup runs after it', async () => {
      const down = await closedPortUrl();
      // `npx playwright test tests/api/`, the e2e project's folder holding no test yet.
      const config = (setups: string[]) => ({
        [Symbol('configInternalSymbol')]: { globalSetups: setups },
        argv: ['node', '/app/node_modules/.bin/playwright', 'test', 'tests/api/'],
        version: '1.65.0',
        reporter: [['@piwitests/reporter', { checkBaseUrl: true }]],
        projects: [
          { name: 'e2e', testDir: '/nowhere/tests/e2e', testMatch: '**/*.spec.ts', testIgnore: [], use: { baseURL: down } },
        ],
      });
      const stops = `${down} (e2e): connect ECONNREFUSED`;
      try {
        await expect(createGlobalSetup({})(config(['/p/piwi.js']))).resolves.toBeUndefined();
        // A setup of the user's, chained or of its own, may write a test file the filter matches.
        await expect(createGlobalSetup({}, () => undefined)(config(['/p/piwi.js']))).rejects.toThrow(stops);
        await expect(createGlobalSetup({})(config(['/p/piwi.js', '/p/seed.ts']))).rejects.toThrow(stops);
      } finally {
        delete (globalThis as Record<symbol, unknown>)[Symbol.for('piwi.baseUrlCheck.pending')];
      }
    }, 60_000);

    it('is off by default, and PIWI_CHECK_BASE_URL turns it on', async () => {
      const { server, url, requests } = await startServer((_req, res) =>
        jsonRes(res, 200, { runId: 5, setupToken: 't' }),
      );
      cleanupNames.push('base-url-default');
      const baseURL = await closedPortUrl();
      const config = { reporter: [PIWI_REPORTER_ENTRY], projects: [{ name: 'chromium', use: { baseURL } }] };
      try {
        await createGlobalSetup({ serverUrl: url, projectName: 'base-url-default' })(config);
        expect(requests.filter((r) => r.url === '/api/test-runs/setup')).toHaveLength(1);

        process.env.PIWI_CHECK_BASE_URL = 'true';
        await expect(createGlobalSetup({ serverUrl: url, projectName: 'base-url-default' })(config)).rejects.toThrow(
          'The app under test did not answer',
        );
        expect(requests.filter((r) => r.url === '/api/test-runs/setup')).toHaveLength(1);
      } finally {
        delete process.env.PIWI_CHECK_BASE_URL;
        await new Promise<void>((r) => server.close(() => r()));
      }
    }, 20_000);
  });
});

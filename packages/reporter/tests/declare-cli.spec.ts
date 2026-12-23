import { describe, it, expect, vi, afterEach } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { declareBody, jobInstanceIds, parseDeclareArgs, runDeclare } from '../src/cli/declare.js';
import { computeInstanceId } from '../src/internal/support/instance-id.js';
import { Logger } from '../src/internal/support/logger.js';

const CONNECTION = ['--server-url', 'https://piwi.example.com/', '--api-key', 'pd_key', '--project', 'checkout'];

afterEach(() => {
  vi.restoreAllMocks();
});

describe('parseDeclareArgs', () => {
  it('reads the reason, the status and the connection', () => {
    expect(parseDeclareArgs(['--reason', ' npm ci failed ', '--status=timedout', ...CONNECTION], {})).toEqual({
      serverUrl: 'https://piwi.example.com',
      apiKey: 'pd_key',
      project: 'checkout',
      reason: 'npm ci failed',
      status: 'timedout',
      suite: null,
      runLabel: null,
    });
  });

  it('takes the suite, the run label and the connection from the environment', () => {
    const args = parseDeclareArgs(['--reason', 'build failed'], {
      PIWI_DASHBOARD_URL: 'https://piwi.example.com',
      PIWI_PROJECT_NAME: 'checkout',
      PIWI_SUITE: 'smoke',
      PIWI_RUN_LABEL: 'nightly-7',
    });
    expect(args).toMatchObject({ project: 'checkout', suite: 'smoke', runLabel: 'nightly-7', status: 'failed' });
  });

  it('keeps the run label as the reporter reads it, white space included', () => {
    const env = { PIWI_DASHBOARD_URL: 'https://piwi.example.com', PIWI_PROJECT_NAME: 'checkout' };
    expect(parseDeclareArgs(['--reason', 'x'], { ...env, PIWI_RUN_LABEL: 'nightly-7\n' }).runLabel).toBe('nightly-7\n');
    expect(parseDeclareArgs(['--reason', 'x'], { ...env, PIWI_RUN_LABEL: '' }).runLabel).toBeNull();
  });

  it('refuses a missing reason, an unknown status and an unknown option', () => {
    expect(() => parseDeclareArgs(CONNECTION, {})).toThrow('--reason is required');
    expect(() => parseDeclareArgs(['--reason', 'x', '--status', 'passed', ...CONNECTION], {})).toThrow(
      '--status is failed, timedout or interrupted',
    );
    expect(() => parseDeclareArgs(['--reason', 'x', '--verbose', ...CONNECTION], {})).toThrow(
      'unknown option --verbose',
    );
    expect(() => parseDeclareArgs(['--reason'], {})).toThrow('--reason expects a value');
  });

  it('cuts the reason to what the dashboard keeps', () => {
    expect(parseDeclareArgs(['--reason', 'x'.repeat(3000), ...CONNECTION], {}).reason).toHaveLength(2000);
  });
});

describe('jobInstanceIds', () => {
  it('is the instance id of the run label the reporter would use', () => {
    expect(jobInstanceIds('checkout', 'nightly-7', {})).toEqual({
      job: computeInstanceId('checkout', 'nightly-7'),
      sharded: null,
    });
  });

  it('names the job’s own id and its pipeline’s, which a sharded run reports under', () => {
    const github = { GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '5', GITHUB_RUN_ATTEMPT: '2', GITHUB_JOB: 'e2e' };
    expect(jobInstanceIds('checkout', null, github)).toEqual({
      job: computeInstanceId('checkout', '5-2|e2e'),
      sharded: computeInstanceId('checkout', '5-2'),
    });
  });

  it('names the machine outside CI with no run label, as the reporter does', () => {
    expect(jobInstanceIds('checkout', null, {})).toEqual({ job: computeInstanceId('checkout', null), sharded: null });
  });
});

describe('declareBody', () => {
  it('names the project, the reason, the suite and the environment', () => {
    const args = parseDeclareArgs(
      ['--reason', 'npm ci failed', '--suite', 'smoke', '--run-label', 'l1', ...CONNECTION],
      {},
    );
    const body = declareBody(args, process.cwd(), { PIWI_ENVIRONMENT: 'staging' }, new Logger(false));
    expect(body).toMatchObject({
      projectName: 'checkout',
      status: 'failed',
      reason: 'npm ci failed',
      suite: 'smoke',
      environment: 'staging',
      instanceId: computeInstanceId('checkout', 'l1'),
    });
    expect(body).not.toHaveProperty('shardedInstanceId');
    expect(typeof body.startTime).toBe('string');
  });
});

describe('runDeclare', () => {
  async function withServer(answer: { status: number; body: unknown }, run: (url: string) => Promise<void>) {
    const requests: Array<{ url?: string; key?: string; body: unknown }> = [];
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        requests.push({ url: req.url, key: req.headers['x-api-key'] as string | undefined, body: JSON.parse(raw) });
        res.writeHead(answer.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(answer.body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    return requests;
  }

  it('posts the run and says where it is', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const requests = await withServer(
      { status: 200, body: { declared: true, runId: 9, runUrl: 'https://piwi.example.com/test-runs/9' } },
      async (url) => {
        const args = ['--reason', 'npm ci failed', '--server-url', url, '--api-key', 'pd_key', '--project', 'checkout'];
        expect(await runDeclare(args, {})).toBe(0);
      },
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: '/api/test-runs/declare',
      key: 'pd_key',
      body: { reason: 'npm ci failed' },
    });
    expect(log).toHaveBeenCalledWith('piwi run declare: recorded run #9: https://piwi.example.com/test-runs/9');
  });

  it('says nothing was recorded when the job’s tests reported', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await withServer({ status: 200, body: { declared: false, runId: 8, runUrl: 'u' } }, async (url) => {
      expect(await runDeclare(['--reason', 'x', '--server-url', url, '--project', 'checkout'], {})).toBe(0);
    });
    expect(log.mock.calls[0]![0]).toContain('already reported run #8');
  });

  it('prints a run page the dashboard names by its path under the dashboard’s address', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    let server = '';
    await withServer({ status: 200, body: { declared: true, runId: 9, runUrl: '/test-runs/9' } }, async (url) => {
      server = url;
      expect(await runDeclare(['--reason', 'x', '--server-url', url, '--project', 'checkout'], {})).toBe(0);
    });
    expect(log).toHaveBeenCalledWith(`piwi run declare: recorded run #9: ${server}/test-runs/9`);
  });

  it('exits 2 when the dashboard refuses', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await withServer({ status: 403, body: { message: 'Insufficient permissions' } }, async (url) => {
      expect(await runDeclare(['--reason', 'x', '--server-url', url, '--project', 'checkout'], {})).toBe(2);
    });
    expect(error.mock.calls[0]![0]).toContain('403');
  });

  it('exits 2 on bad arguments, and prints its help', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runDeclare(['--status', 'failed'], {})).toBe(2);
    expect(await runDeclare(['--help'], {})).toBe(0);
    expect(log.mock.calls[0]![0]).toContain('piwi run declare');
  });
});

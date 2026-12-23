import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dashboardBytes, dashboardJson, isUnavailable } from '../src/internal/support/dashboard-request.js';
import type { DashboardError } from '../src/internal/support/dashboard-request.js';

const { sleep } = vi.hoisted(() => ({ sleep: vi.fn(async (_ms: number) => undefined) }));
vi.mock('node:timers/promises', () => ({ setTimeout: sleep }));

const DASHBOARD = { serverUrl: 'https://dash.example', apiKey: 'k' };

/** A failed `fetch`, as Node reports a network error. */
const networkError = (code: string, message = code) =>
  Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(message), { code }) });

const failure = (promise: Promise<unknown>): Promise<DashboardError> =>
  promise.then(
    () => {
      throw new Error('expected a failure');
    },
    (error: DashboardError) => error,
  );

describe('a command’s request to the dashboard', () => {
  let error: ReturnType<typeof vi.spyOn>;
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

  beforeEach(() => {
    fetchMock.mockReset();
    sleep.mockClear();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('HTTPS_PROXY', '');
    vi.stubEnv('https_proxy', '');
    vi.stubEnv('HTTP_PROXY', '');
    vi.stubEnv('http_proxy', '');
    error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('carries the key and the body, with a time limit, and reads the answer', async () => {
    fetchMock.mockImplementation(async () => Response.json({ ok: 1 }));
    expect(await dashboardJson(DASHBOARD, '/api/x', { body: { a: 1 } })).toEqual({ ok: 1 });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://dash.example/api/x');
    expect(init).toMatchObject({ method: 'POST', body: '{"a":1}' });
    expect(new Headers(init!.headers).get('X-API-Key')).toBe('k');
    expect(init!.signal).toBeInstanceOf(AbortSignal);
    await dashboardJson({ serverUrl: DASHBOARD.serverUrl }, '/api/x');
    expect(fetchMock.mock.calls[1]![1]).toMatchObject({ method: 'GET' });
    expect(new Headers(fetchMock.mock.calls[1]![1]!.headers).has('X-API-Key')).toBe(false);
  });

  it('tries again after a network error, a proxy’s 502, 503 or 504 and a rate limit, saying so', async () => {
    fetchMock
      .mockRejectedValueOnce(networkError('ECONNRESET'))
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'Retry-After': '7' } }))
      .mockResolvedValueOnce(new Response('bytes', { headers: { 'X-Piwi-Verdict': 'good' } }));
    const { bytes, headers } = await dashboardBytes(DASHBOARD, '/api/x');
    expect(new TextDecoder().decode(bytes)).toBe('bytes');
    expect(headers.get('X-Piwi-Verdict')).toBe('good');
    expect(sleep.mock.calls).toEqual([[1_000], [7_000]]);
    expect(String(error.mock.calls[0]![0])).toBe(
      'piwi: could not reach https://dash.example: ECONNRESET; trying again in 1 s',
    );
  });

  it('gives up after the third try, as one the dashboard could not answer', async () => {
    fetchMock.mockImplementation(async () => new Response('', { status: 503 }));
    const failed = await failure(dashboardJson(DASHBOARD, '/api/x'));
    expect(failed).toMatchObject({ status: 503, message: 'the dashboard answered 503' });
    expect(isUnavailable(failed)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('asks once for a refusal, and a request that ran out of time', async () => {
    fetchMock.mockImplementation(async () => Response.json({ message: 'No such project' }, { status: 404 }));
    const refused = await failure(dashboardJson(DASHBOARD, '/api/x'));
    expect(refused.message).toBe('the dashboard answered 404: No such project');
    expect(isUnavailable(refused)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockReset().mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
    const late = await failure(dashboardJson(DASHBOARD, '/api/x', { timeoutMs: 5_000 }));
    expect(late.message).toBe('https://dash.example did not answer within 5 s');
    expect(isUnavailable(late)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('asks once a port of this machine nothing listens on', async () => {
    fetchMock.mockRejectedValue(networkError('ECONNREFUSED'));
    await failure(dashboardJson({ serverUrl: 'http://127.0.0.1:9' }, '/api/x'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('names the proxy the environment sets and Node does not use', async () => {
    fetchMock.mockRejectedValue(networkError('ENOTFOUND'));
    vi.stubEnv('HTTPS_PROXY', 'http://proxy:3128');
    vi.stubEnv('NODE_USE_ENV_PROXY', '');
    expect((await failure(dashboardJson(DASHBOARD, '/api/x'))).message).toContain('NODE_USE_ENV_PROXY=1');
    vi.stubEnv('NODE_USE_ENV_PROXY', '1');
    expect((await failure(dashboardJson(DASHBOARD, '/api/x'))).message).not.toContain('NODE_USE_ENV_PROXY');
  });

  it('says when the answer is a page, such as a sign-in one', async () => {
    fetchMock.mockImplementation(
      async () => new Response('<html>Sign in</html>', { headers: { 'content-type': 'text/html' } }),
    );
    const failed = await failure(dashboardJson(DASHBOARD, '/api/x?key=1'));
    expect(failed.message).toContain('the answer to /api/x is not JSON (text/html)');
    expect(isUnavailable(failed)).toBe(false);
  });

  it('refuses an address that holds a password before any request', async () => {
    await expect(dashboardJson({ serverUrl: 'https://u:p@dash.example' }, '/api/x')).rejects.toThrow(/password/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

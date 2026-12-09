import { describe, test, expect, vi, afterEach, beforeEach } from 'vitest';
import { waitForApproval, type ConnectPoll } from '../../src/shared/connect-flow';
import { describeClient } from '../../src/shared/client-info';
import {
  addServerPattern,
  fetchBugReports,
  fetchBugReportSteps,
  fetchServerPatterns,
  pollConnect,
  sendBugReport,
  startConnect,
} from '../../src/shared/piwi-client';
import { setInstanceApiKey, type ConnectionSettings } from '../../src/shared/connection-settings';
import { memoryLocalStorage, memorySecretArea } from './memory-secret-area';
import type * as SecretStore from '../../src/shared/secret-store';
import { wireHeaders } from '../../src/shared/wire-gap.js';
import { t } from '../../src/shared/i18n';

/** The answer of an instance that is read-only for now. */
const READ_ONLY_BODY = {
  statusCode: 409,
  message: 'This instance is read-only: changes and uploads are refused until it is writable again.',
  data: { errorCode: 'READ_ONLY' },
};

// The extension's IndexedDB, in memory: the client reads the key from it.
const secrets = memorySecretArea();
vi.mock('../../src/shared/secret-store', async (importOriginal) => ({
  ...(await importOriginal<typeof SecretStore>()),
  secretArea: () => secrets,
}));

/** A fake clock: `sleep` advances it, so a ten-minute wait runs instantly. */
function clock() {
  let now = 0;
  const slept: number[] = [];
  return {
    now: () => now,
    sleep: async (ms: number) => {
      slept.push(ms);
      now += ms;
    },
    slept,
  };
}

function answers(...list: Array<ConnectPoll | Error>) {
  const queue = [...list];
  return vi.fn(async () => {
    const next = queue.shift() ?? { status: 'pending' as const };
    if (next instanceof Error) throw next;
    return next;
  });
}

describe('waitForApproval', () => {
  test('polls every interval until approved', async () => {
    const c = clock();
    const poll = answers(
      { status: 'pending' },
      { status: 'pending' },
      { status: 'approved', apiKey: 'pd_x', user: { name: 'Ada' } },
    );
    const outcome = await waitForApproval({ poll, interval: 5, expiresIn: 600, sleep: c.sleep, now: c.now });
    expect(outcome).toEqual({ status: 'approved', apiKey: 'pd_x', user: { name: 'Ada' } });
    expect(c.slept).toEqual([5000, 5000, 5000]);
  });

  test('slow_down lengthens the interval for the rest of the wait', async () => {
    const c = clock();
    const poll = answers({ status: 'slow_down', interval: 10 }, { status: 'pending' }, { status: 'denied' });
    expect(await waitForApproval({ poll, interval: 5, expiresIn: 600, sleep: c.sleep, now: c.now })).toEqual({
      status: 'denied',
    });
    expect(c.slept).toEqual([5000, 10000, 10000]);
  });

  test('gives up as expired at the deadline, and retries a failed request meanwhile', async () => {
    const c = clock();
    const poll = answers(new Error('offline'));
    expect(await waitForApproval({ poll, interval: 5, expiresIn: 20, sleep: c.sleep, now: c.now })).toEqual({
      status: 'expired',
    });
    expect(poll).toHaveBeenCalledTimes(4);
  });

  test('passes the instance’s own expiry through', async () => {
    const c = clock();
    const poll = answers({ status: 'expired' });
    expect((await waitForApproval({ poll, interval: 5, expiresIn: 600, sleep: c.sleep, now: c.now })).status).toBe(
      'expired',
    );
  });

  test('stops when cancelled', async () => {
    const c = clock();
    const controller = new AbortController();
    const poll = vi.fn(async (): Promise<ConnectPoll> => {
      controller.abort();
      return { status: 'pending' };
    });
    expect(
      await waitForApproval({
        poll,
        interval: 5,
        expiresIn: 600,
        sleep: c.sleep,
        now: c.now,
        signal: controller.signal,
      }),
    ).toEqual({ status: 'cancelled' });
    expect(poll).toHaveBeenCalledTimes(1);
  });

  test('a cancel during the wait between polls ends it at once', async () => {
    const controller = new AbortController();
    const poll = answers();
    const outcome = waitForApproval({
      poll,
      interval: 5,
      expiresIn: 600,
      // A real interval: never over within this test.
      sleep: () => new Promise(() => undefined),
      now: () => 0,
      signal: controller.signal,
    });
    controller.abort();
    expect(await outcome).toEqual({ status: 'cancelled' });
    expect(poll).not.toHaveBeenCalled();
  });

  test('a cancel while a poll is unanswered ends the wait at once', async () => {
    const controller = new AbortController();
    let polled!: () => void;
    const asked = new Promise<void>((resolve) => (polled = resolve));
    const outcome = waitForApproval({
      poll: () => {
        polled();
        return new Promise<ConnectPoll>(() => undefined);
      },
      interval: 5,
      expiresIn: 600,
      sleep: async () => undefined,
      now: () => 0,
      signal: controller.signal,
    });
    await asked;
    controller.abort();
    expect(await outcome).toEqual({ status: 'cancelled' });
  });
});

describe('describeClient', () => {
  test.each([
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
      'Chrome',
      'Windows',
    ],
    [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0',
      'Edge',
      'macOS',
    ],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:143.0) Gecko/20100101 Firefox/143.0', 'Firefox', 'Linux'],
    [
      'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
      'Chrome',
      'ChromeOS',
    ],
    ['something else', 'a browser', ''],
  ])('%s', (ua, browser, os) => {
    expect(describeClient(ua)).toEqual({ browser, os });
  });
});

function respond(status: number, body: unknown = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const settings: ConnectionSettings = {
  instanceUrl: 'https://piwi.test/',
  projectMappings: [],
  serverMappings: [],
  serverProjects: [],
  serverSyncedAt: 0,
  connectedAs: '',
};

describe('the connect and pattern requests', () => {
  beforeEach(async () => {
    (globalThis as any).chrome = { storage: { local: memoryLocalStorage().local } };
    secrets.data.clear();
    await setInstanceApiKey(settings.instanceUrl, 'pd_key');
  });
  afterEach(() => vi.unstubAllGlobals());

  test('startConnect posts the client and reads the codes', async () => {
    const fetchMock = vi.fn(async () =>
      respond(200, {
        deviceCode: 'pdc_x',
        userCode: 'BCDF-GHJK',
        verificationUrl: 'https://piwi.test/extension/connect?code=BCDF-GHJK',
        interval: 5,
        expiresIn: 600,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const start = await startConnect('https://piwi.test/', { browser: 'Chrome', os: 'Linux' });
    expect(start.userCode).toBe('BCDF-GHJK');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://piwi.test/api/extension/connect');
    expect(JSON.parse(String(init.body))).toEqual({ browser: 'Chrome', os: 'Linux' });
  });

  test('startConnect names an older instance and a rate limit', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond(404)),
    );
    await expect(startConnect('https://piwi.test', { browser: 'Chrome', os: '' })).rejects.toThrow(/one step/);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond(429)),
    );
    await expect(startConnect('https://piwi.test', { browser: 'Chrome', os: '' })).rejects.toThrow(/Too many/);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond(409, READ_ONLY_BODY)),
    );
    await expect(startConnect('https://piwi.test', { browser: 'Chrome', os: '' })).rejects.toThrow(
      t('options_connectReadOnly'),
    );
  });

  test('pollConnect ends the wait when the instance refuses it as read-only', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond(409, READ_ONLY_BODY)),
    );
    expect(await pollConnect('https://piwi.test', 'pdc_x')).toEqual({
      status: 'refused',
      message: t('options_connectReadOnly'),
    });
    const outcome = await waitForApproval({
      poll: () => pollConnect('https://piwi.test', 'pdc_x'),
      interval: 1,
      expiresIn: 600,
      sleep: async () => {},
      now: () => 0,
    });
    expect(outcome).toEqual({ status: 'refused', message: t('options_connectReadOnly') });
  });

  test('sendBugReport says a full instance takes no screenshots, so the report goes without them', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        respond(409, {
          statusCode: 409,
          message: 'The storage quota is reached: files are not kept, results are.',
          data: { errorCode: 'STORAGE_QUOTA_FILES_REFUSED' },
        }),
      ),
    );
    const send = { report: { title: 'Total is wrong' }, screenshots: [{ name: 'a.png', bytes: new Uint8Array([1]) }] };
    await expect(sendBugReport(settings, 1, send as never)).rejects.toThrow(t('common_instanceQuotaFiles'));
  });

  test('sendBugReport says a 403 by its code: the key refused, a role that cannot send, or its status', async () => {
    const send = { report: { title: 'Total is wrong' }, screenshots: [] };
    const refused = async (body?: unknown) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => respond(403, body)),
      );
      return sendBugReport(settings, 1, send as never).catch((error: Error) => error.message);
    };
    expect(await refused({ statusCode: 403, message: 'Refused', data: { errorCode: 'APP_KEY_ONLY' } })).toBe(
      t('common_apiKeyRejected'),
    );
    expect(
      await refused({ statusCode: 403, message: 'No access to this project', data: { errorCode: 'FORBIDDEN' } }),
    ).toBe(t('common_sendForbidden'));
    expect(await refused()).toBe(t('common_instanceStatus', { status: 403 }));
  });

  test('the reads of bug reports tell a report gone from an instance without bug reports, and a 400 by its message', async () => {
    // The list's route answers no 404 of its own: a 404 there is a route the instance does not have.
    const reads = [
      { read: () => fetchBugReports(settings, 1), gone: t('common_bugReportsUnsupported') },
      { read: () => fetchBugReportSteps(settings, 7), gone: t('common_bugReportGone') },
    ];
    for (const { read, gone } of reads) {
      const answer = async (status: number, body?: unknown) => {
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => respond(status, body)),
        );
        return read().catch((error: Error) => error.message);
      };
      // The dashboard's own 404 names its code; a route an older instance does not have answers without one.
      expect(
        await answer(404, { statusCode: 404, message: 'Bug report not found', data: { errorCode: 'NOT_FOUND' } }),
      ).toBe(gone);
      expect(await answer(404, { statusCode: 404, statusMessage: 'Page not found: /api/bug-reports/7' })).toBe(
        t('common_bugReportsUnsupported'),
      );
      expect(
        await answer(400, { statusCode: 400, message: 'Invalid bug report ID', data: { errorCode: 'BAD_REQUEST' } }),
      ).toBe(t('common_readRefused', { error: 'Invalid bug report ID' }));
    }
  });

  test('the reads of bug reports say a 403 by its code: the key refused, a role that cannot read, or its status', async () => {
    const reads = {
      list: () => fetchBugReports(settings, 1),
      steps: () => fetchBugReportSteps(settings, 7),
    };
    for (const read of Object.values(reads)) {
      const refused = async (body?: unknown) => {
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => respond(403, body)),
        );
        return read().catch((error: Error) => error.message);
      };
      expect(await refused({ statusCode: 403, message: 'Refused', data: { errorCode: 'APP_KEY_ONLY' } })).toBe(
        t('common_apiKeyRejected'),
      );
      expect(
        await refused({ statusCode: 403, message: 'No access to this project', data: { errorCode: 'FORBIDDEN' } }),
      ).toBe(t('common_readForbidden'));
      expect(await refused()).toBe(t('common_instanceStatus', { status: 403 }));
    }
  });

  test('startConnect refuses a verification page that is not a web page', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond(200, { deviceCode: 'a', userCode: 'b', verificationUrl: 'javascript:alert(1)' })),
    );
    await expect(startConnect('https://piwi.test', { browser: 'Chrome', os: '' })).rejects.toThrow();
  });

  test('pollConnect reads each status, and a 429 as slow_down', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond(200, { status: 'approved', apiKey: 'pd_k', user: { name: 'Ada' } })),
    );
    expect(await pollConnect('https://piwi.test', 'pdc_x')).toEqual({
      status: 'approved',
      apiKey: 'pd_k',
      user: { name: 'Ada' },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond(200, { status: 'pending' })),
    );
    expect(await pollConnect('https://piwi.test', 'pdc_x')).toEqual({ status: 'pending' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond(429)),
    );
    expect((await pollConnect('https://piwi.test', 'pdc_x')).status).toBe('slow_down');
  });

  test('fetchServerPatterns sends the key and reads the answer', async () => {
    const fetchMock = vi.fn(async () =>
      respond(200, {
        user: { name: 'Ada' },
        items: [{ projectId: 1, projectLabel: 'Shop', pattern: 'https://a/**' }],
        projects: [],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const answer = await fetchServerPatterns(settings);
    expect(answer.user).toEqual({ name: 'Ada' });
    expect(answer.items).toHaveLength(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://piwi.test/api/extension/url-patterns');
    expect(init.headers).toEqual({ ...wireHeaders(), 'X-API-Key': 'pd_key' });
  });

  test('fetchServerPatterns says the key is refused only for a 401 or a 403 that names it', async () => {
    const refused = async (status: number, body?: unknown) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => respond(status, body)),
      );
      return fetchServerPatterns(settings).catch((error: Error) => error.message);
    };
    expect(await refused(401)).toBe(t('common_apiKeyRejected'));
    expect(await refused(403, { statusCode: 403, message: 'Refused', data: { errorCode: 'APP_KEY_ONLY' } })).toBe(
      t('common_apiKeyRejected'),
    );
    expect(
      await refused(403, { statusCode: 403, message: 'Insufficient permissions', data: { errorCode: 'FORBIDDEN' } }),
    ).toBe(t('common_permissionMissing'));
    expect(await refused(403)).toBe(t('common_instanceStatus', { status: 403 }));
  });

  test('addServerPattern explains a refusal', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        respond(403, { statusCode: 403, message: 'Insufficient permissions', data: { errorCode: 'FORBIDDEN' } }),
      ),
    );
    await expect(addServerPattern(settings, 1, { pattern: 'https://a/**' })).rejects.toThrow(/role/);
    // A 403 with no code of the dashboard's: something else at the address answered.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond(403)),
    );
    await expect(addServerPattern(settings, 1, { pattern: 'https://a/**' })).rejects.toThrow(
      t('common_instanceStatus', { status: 403 }),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond(403, { statusCode: 403, message: 'Refused', data: { errorCode: 'APP_KEY_ONLY' } })),
    );
    await expect(addServerPattern(settings, 1, { pattern: 'https://a/**' })).rejects.toThrow(
      t('common_apiKeyRejected'),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond(409)),
    );
    await expect(addServerPattern(settings, 1, { pattern: 'https://a/**' })).rejects.toThrow(/already/);
    // A read-only instance refuses with 409 too, and says so by its code: nothing about a duplicate.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond(409, READ_ONLY_BODY)),
    );
    await expect(addServerPattern(settings, 1, { pattern: 'https://a/**' })).rejects.toThrow(
      t('common_instanceReadOnly'),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond(201, { items: [] })),
    );
    await expect(addServerPattern(settings, 1, { pattern: 'https://a/**' })).resolves.toBeUndefined();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONNECTION_HEALTH_KEY,
  coerceConnectionHealth,
  getConnectionHealth,
  healthOutcome,
  healthPill,
  healthSentence,
  nextHealth,
  recordConnectionHealth,
  withConnectionHealth,
  type ConnectionHealth,
} from '../../src/shared/connection-health';
import { handleRefreshCatalog, handleRefreshLocatorIndex } from '../../src/background/project-refresh';
import { handleListBugReports } from '../../src/background/bug-reports';
import {
  getConnectionSettings,
  markDesktopApiKey,
  setConnectionSettings,
  setInstanceApiKey,
} from '../../src/shared/connection-settings';
import {
  changeLiveWatch,
  controlCiTest,
  fetchServerPatterns,
  letGoCiTest,
  openLiveWatch,
  openRunStream,
} from '../../src/shared/piwi-client';
import { desktopHealth } from './desktop-health';
import { t } from '../../src/shared/i18n';
import { memoryLocalStorage, memorySecretArea } from './memory-secret-area';
import { setBrowserLanguage } from './setup-i18n';
import type * as SecretStore from '../../src/shared/secret-store';

const secrets = memorySecretArea();
vi.mock('../../src/shared/secret-store', async (importOriginal) => ({
  ...(await importOriginal<typeof SecretStore>()),
  secretArea: () => secrets,
}));

const INSTANCE = 'https://piwi.example.com';
const NOW = new Date(2026, 9, 22, 14, 30).getTime();
const MINUTE = 60_000;

let local: ReturnType<typeof memoryLocalStorage>;

beforeEach(() => {
  local = memoryLocalStorage();
  (globalThis as any).chrome = {
    storage: { local: local.local, session: memoryLocalStorage().local },
    runtime: { getURL: (path: string) => `chrome-extension://piwipicker/${path}` },
  };
});

afterEach(() => vi.unstubAllGlobals());

describe('the outcome a request’s error stands for', () => {
  it('reads nothing answering, a refused key and any other answer from the sentence thrown', () => {
    expect(healthOutcome(new Error(t('common_instanceUnreachable')))).toBe('unreachable');
    expect(healthOutcome(new Error(t('common_instanceRedirects')))).toBe('unreachable');
    expect(healthOutcome(new Error(t('common_desktopUnreachable')))).toBe('unreachable');
    expect(healthOutcome(new Error(t('common_instanceNotRunning')))).toBe('not-running');
    expect(healthOutcome(new Error(t('common_desktopNotProven')))).toBe('unauthorized');
    expect(healthOutcome(new Error(t('common_apiKeyRejected')))).toBe('unauthorized');
    expect(healthOutcome(new Error(t('common_projectKeyRejected')))).toBe('unauthorized');
    expect(healthOutcome(new Error(t('common_catalogFailed', { status: 401 })))).toBe('unauthorized');
    // A 403 that names no code of the dashboard's: something else at the address answered.
    expect(healthOutcome(new Error(t('common_instanceStatus', { status: 403 })))).toBe('error');
    expect(healthOutcome(new Error(t('common_catalogFailed', { status: 403 })))).toBe('error');
    expect(healthOutcome(new Error(t('common_catalogFailed', { status: 500 })))).toBe('error');
    expect(healthOutcome(new Error(t('common_instanceNotPiwi')))).toBe('error');
    expect(healthOutcome('anything')).toBe('error');
  });

  it('counts an answer that says the instance works and the key is accepted as ok', () => {
    expect(healthOutcome(new Error(t('common_noLocatorIndex')))).toBe('ok');
    expect(healthOutcome(new Error(t('common_permissionMissing')))).toBe('ok');
    expect(healthOutcome(new Error(t('common_sendForbidden')))).toBe('ok');
    expect(healthOutcome(new Error(t('common_readForbidden')))).toBe('ok');
    expect(healthOutcome(new Error(t('common_bugReportGone')))).toBe('ok');
    expect(healthOutcome(new Error(t('common_readRefused', { error: 'Invalid bug report ID' })))).toBe('ok');
    expect(healthOutcome(new Error(t('common_sendRefused', { error: 'title is required' })))).toBe('ok');
    expect(healthOutcome(new Error(t('options_serverUnsupported')))).toBe('ok');
    expect(healthOutcome(new Error(t('common_instanceReadOnly')))).toBe('ok');
    expect(healthOutcome(new Error(t('common_instanceQuotaFiles')))).toBe('ok');
  });

  it('reads the sentence in the interface language', () => {
    setBrowserLanguage('fr', 'fr-FR');
    expect(healthOutcome(new Error(t('common_instanceUnreachable')))).toBe('unreachable');
    expect(healthOutcome(new Error(t('common_locatorIndexStatus', { status: 401 })))).toBe('unauthorized');
  });
});

describe('the record kept', () => {
  it('keeps the start of a run while the outcome repeats, and starts again when it changes', () => {
    const first = nextHealth(null, INSTANCE, 'unreachable', NOW);
    expect(first).toEqual({ instanceUrl: INSTANCE, outcome: 'unreachable', checkedAt: NOW, since: NOW });
    const again = nextHealth(first, INSTANCE, 'unreachable', NOW + 5 * MINUTE);
    expect(again).toEqual({ instanceUrl: INSTANCE, outcome: 'unreachable', checkedAt: NOW + 5 * MINUTE, since: NOW });
    expect(nextHealth(again, INSTANCE, 'ok', NOW + 6 * MINUTE).since).toBe(NOW + 6 * MINUTE);
    // Another instance's run is not this one's.
    expect(nextHealth(again, 'https://other.example', 'unreachable', NOW + 6 * MINUTE).since).toBe(NOW + 6 * MINUTE);
  });

  it('reads back only a well-formed record', () => {
    expect(coerceConnectionHealth(null)).toBeNull();
    expect(coerceConnectionHealth({ instanceUrl: INSTANCE, outcome: 'fine', checkedAt: NOW })).toBeNull();
    expect(coerceConnectionHealth({ instanceUrl: INSTANCE, outcome: 'ok', checkedAt: 'now' })).toBeNull();
    expect(coerceConnectionHealth({ instanceUrl: INSTANCE, outcome: 'ok', checkedAt: NOW })).toEqual({
      instanceUrl: INSTANCE,
      outcome: 'ok',
      checkedAt: NOW,
      since: NOW,
    });
  });

  it('is read for the instance it was written for only', async () => {
    await recordConnectionHealth(INSTANCE, 'unauthorized', NOW);
    expect(await getConnectionHealth(INSTANCE)).toMatchObject({ outcome: 'unauthorized', since: NOW });
    expect(await getConnectionHealth('https://other.example')).toBeNull();
    expect(await getConnectionHealth('')).toBeNull();
  });

  it('never makes a request fail: a storage that throws leaves the answer as it was', async () => {
    local.failNextSet = true;
    await expect(withConnectionHealth(INSTANCE, async () => 42)).resolves.toBe(42);
  });

  it('records nothing for a request the extension aborted itself', async () => {
    await withConnectionHealth(INSTANCE, async () => 'answer');
    const before = await getConnectionHealth(INSTANCE);
    const abort = new AbortController();
    abort.abort();
    await expect(
      withConnectionHealth(INSTANCE, async () => {
        throw abort.signal.reason;
      }),
    ).rejects.toBe(abort.signal.reason);
    expect(await getConnectionHealth(INSTANCE)).toEqual(before);
  });

  it('passes the answer or the error on unchanged', async () => {
    await expect(withConnectionHealth(INSTANCE, async () => 'answer')).resolves.toBe('answer');
    expect((await getConnectionHealth(INSTANCE))?.outcome).toBe('ok');
    const refused = new Error(t('common_apiKeyRejected'));
    await expect(
      withConnectionHealth(INSTANCE, async () => {
        throw refused;
      }),
    ).rejects.toBe(refused);
    expect((await getConnectionHealth(INSTANCE))?.outcome).toBe('unauthorized');
  });

  it('reads an answer a request resolves with: a page saying the instance is not running, a refusal of its own as ok', async () => {
    const notRunning = Response.json(
      { statusCode: 503, message: 'Not running.', data: { errorCode: 'INSTANCE_NOT_RUNNING' } },
      { status: 503 },
    );
    await expect(withConnectionHealth(INSTANCE, async () => notRunning)).resolves.toBe(notRunning);
    expect((await getConnectionHealth(INSTANCE))?.outcome).toBe('not-running');
    expect(await notRunning.json()).toMatchObject({ data: { errorCode: 'INSTANCE_NOT_RUNNING' } });
    const held = { statusCode: 409, message: 'This test is not held.', data: { errorCode: 'CONFLICT' } };
    await withConnectionHealth(INSTANCE, async () => Response.json(held, { status: 409 }));
    expect((await getConnectionHealth(INSTANCE))?.outcome).toBe('ok');
  });
});

describe('what the popup and the settings say', () => {
  const health = (outcome: ConnectionHealth['outcome'], since = NOW - 90 * MINUTE): ConnectionHealth => ({
    instanceUrl: `${INSTANCE}/`,
    outcome,
    checkedAt: NOW - 5 * MINUTE,
    since,
  });
  const text = (parts: Array<Node | string>) => parts.map((part) => (typeof part === 'string' ? part : '')).join('');

  it('names the host and when it was checked, or since when it fails, with what to do', () => {
    expect(text(healthSentence(health('ok'), NOW))).toBe('Connected to piwi.example.com, checked 5 minutes ago.');
    expect(text(healthSentence(health('unreachable'), NOW))).toMatch(
      /^piwi\.example\.com has not answered since 1:00\sPM, check the settings\.$/,
    );
    expect(text(healthSentence(health('unauthorized'), NOW))).toMatch(
      /has refused the API key since 1:00\sPM, connect again in the settings\.$/,
    );
    expect(text(healthSentence(health('error'), NOW))).toMatch(/has answered with errors since 1:00\sPM/);
    expect(text(healthSentence(health('not-running'), NOW))).toMatch(
      /^piwi\.example\.com has not been running since 1:00\sPM: it is starting, or whoever runs it stopped it\.$/,
    );
    // A failure since another day names the day.
    expect(text(healthSentence(health('unreachable', NOW - 2 * 24 * 60 * MINUTE), NOW))).toMatch(/since Oct 20/);
  });

  it('hands the words of what to do to the caller, to make them a link', () => {
    const parts = healthSentence(health('unreachable'), NOW, (words) => `[${words}]`);
    expect(parts.join('')).toMatch(/, \[check the settings\]\.$/);
  });

  it('says the same in a few words on the settings page’s pill', () => {
    expect(healthPill(health('ok'), NOW)).toBe('Answered 5 minutes ago');
    expect(healthPill(health('unauthorized'), NOW)).toMatch(/^Key refused since 1:00\sPM$/);
    expect(healthPill(health('unreachable'), NOW)).toMatch(/^No answer since 1:00\sPM$/);
    expect(healthPill(health('not-running'), NOW)).toMatch(/^Not running since 1:00\sPM$/);
  });

  it('in the interface language', () => {
    setBrowserLanguage('fr', 'fr-FR');
    expect(text(healthSentence(health('ok'), NOW))).toBe('Connecté à piwi.example.com, vérifié il y a 5 minutes.');
    expect(healthPill(health('unreachable'), NOW)).toBe('Sans réponse depuis 13:00');
  });
});

describe('the worker’s requests', () => {
  beforeEach(async () => {
    secrets.data.clear();
    await setConnectionSettings({
      instanceUrl: INSTANCE,
      projectMappings: [{ urlPattern: 'https://staging.shop.test/**', projectId: 1, projectLabel: 'Shop' }],
      serverMappings: [],
      serverProjects: [],
      serverSyncedAt: 0,
      connectedAs: '',
    });
    await setInstanceApiKey(INSTANCE, 'pd_key');
  });

  const shopTab = { url: 'https://staging.shop.test/cart', tab: { url: 'https://staging.shop.test/cart' } };

  it('record what the instance answered, without changing the answer', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 401 })),
    );
    const answer = await handleRefreshCatalog({ projectId: 1, force: true }, shopTab as chrome.runtime.MessageSender);
    expect(answer).toEqual({ ok: false, error: t('common_catalogFailed', { status: 401 }) });
    expect(local.store[CONNECTION_HEALTH_KEY]).toMatchObject({ instanceUrl: INSTANCE, outcome: 'unauthorized' });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    expect(
      await handleRefreshLocatorIndex({ projectId: 1, force: true }, shopTab as chrome.runtime.MessageSender),
    ).toEqual({ ok: false, error: t('common_instanceUnreachable') });
    expect(local.store[CONNECTION_HEALTH_KEY]).toMatchObject({ outcome: 'unreachable' });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ items: [] }), { status: 200 })),
    );
    expect(await handleListBugReports(shopTab.tab as chrome.tabs.Tab)).toMatchObject({ ok: true, items: [] });
    expect(local.store[CONNECTION_HEALTH_KEY]).toMatchObject({ outcome: 'ok' });
  });

  it('read a 403 as the Runs window’s CI requests do, whichever request was answered it', async () => {
    const answers = {
      key: () => Response.json({ statusCode: 403, data: { errorCode: 'APP_KEY_ONLY' } }, { status: 403 }),
      project: () =>
        Response.json(
          { statusCode: 403, message: 'No access to this project', data: { errorCode: 'FORBIDDEN' } },
          { status: 403 },
        ),
      other: () => new Response('<h1>Forbidden</h1>', { status: 403 }),
    };
    const settings = await getConnectionSettings();
    const sender = shopTab as chrome.runtime.MessageSender;
    const requests = [
      () => handleRefreshCatalog({ projectId: 1, force: true }, sender),
      () => handleRefreshLocatorIndex({ projectId: 1, force: true }, sender),
      () => withConnectionHealth(INSTANCE, () => fetchServerPatterns(settings)).catch(() => null),
      () => withConnectionHealth(INSTANCE, () => letGoCiTest(settings, 7, { watch: 'w1', shard: 1, worker: 0 })),
    ];
    for (const [answer, outcome] of [
      ['key', 'unauthorized'],
      ['project', 'ok'],
      ['other', 'error'],
    ] as const) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => answers[answer]()),
      );
      for (const request of requests) {
        await recordConnectionHealth(INSTANCE, 'unreachable');
        await request();
        expect((await getConnectionHealth(INSTANCE))?.outcome).toBe(outcome);
      }
    }
  });

  it('record what the Runs window’s CI requests were answered, refused key or not', async () => {
    const refusal = (status: number, errorCode: string, message = 'Refused') =>
      Response.json({ statusCode: status, message, data: { errorCode } }, { status });
    const outcome = async (answer: () => Response, request: () => Promise<Response>) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => answer()),
      );
      const response = await withConnectionHealth(INSTANCE, request);
      expect(response).toBeInstanceOf(Response);
      return (await getConnectionHealth(INSTANCE))?.outcome;
    };
    const settings = await getConnectionSettings();
    const body = { watch: 'w1', shard: 1, worker: 0 };
    const signal = new AbortController().signal;
    const watch = () => openLiveWatch(settings, 7, new URLSearchParams({ worker: '0' }), signal);
    const control = () => controlCiTest(settings, 7, { ...body, action: 'pause' });
    const letGo = () => letGoCiTest(settings, 7, body);
    const change = () => changeLiveWatch(settings, 7, { watch: 'w1', tiles: true });
    const stream = () => openRunStream(settings, 7, signal);

    expect(await outcome(() => new Response('{}', { status: 200 }), stream)).toBe('ok');
    // A revoked key.
    expect(await outcome(() => refusal(401, 'UNAUTHORIZED', 'Invalid or expired API key'), watch)).toBe('unauthorized');
    expect(await outcome(() => new Response('', { status: 401 }), stream)).toBe('unauthorized');
    // A connected app's key, refused on every route but that app's.
    expect(await outcome(() => refusal(403, 'APP_KEY_ONLY'), letGo)).toBe('unauthorized');
    // A key the instance accepts, refused one control, one watch or one project.
    expect(await outcome(() => refusal(403, 'FORBIDDEN', 'You may watch this run, not control it.'), control)).toBe(
      'ok',
    );
    expect(await outcome(() => refusal(403, 'FORBIDDEN', 'Insufficient permissions'), letGo)).toBe('ok');
    expect(await outcome(() => refusal(403, 'FORBIDDEN', 'No access to this project'), watch)).toBe('ok');
    expect(await outcome(() => refusal(404, 'NOT_FOUND', 'No such watch of this run.'), change)).toBe('ok');
    expect(await outcome(() => refusal(409, 'CONFLICT', 'This test is not held.'), letGo)).toBe('ok');
    expect(await outcome(() => refusal(410, 'INTERNAL', 'The run is no longer live'), watch)).toBe('ok');
    // A page in front of the instance: one that says it is not running, and one that is not Piwi's.
    expect(await outcome(() => refusal(503, 'INSTANCE_NOT_RUNNING'), control)).toBe('not-running');
    expect(await outcome(() => new Response('<h1>Bad gateway</h1>', { status: 502 }), stream)).toBe('error');
    expect(await outcome(() => new Response('<h1>Forbidden</h1>', { status: 403 }), control)).toBe('error');
  });

  it('record a CI request that reached nothing, or that was given up on, as unreachable', async () => {
    const settings = await getConnectionSettings();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    await expect(withConnectionHealth(INSTANCE, () => letGoCiTest(settings, 7, { watch: 'w1' }))).rejects.toThrow(
      TypeError,
    );
    expect((await getConnectionHealth(INSTANCE))?.outcome).toBe('unreachable');
    await recordConnectionHealth(INSTANCE, 'ok');
    const given = new DOMException('The instance stopped answering.', 'TimeoutError');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw given;
      }),
    );
    const signal = new AbortController().signal;
    await expect(withConnectionHealth(INSTANCE, () => openRunStream(settings, 7, signal))).rejects.toBe(given);
    expect((await getConnectionHealth(INSTANCE))?.outcome).toBe('unreachable');
  });

  it('send the desktop app kept as the instance its token only once the program there proves it holds it', async () => {
    const app = 'http://127.0.0.1:4318';
    await setConnectionSettings({
      instanceUrl: app,
      projectMappings: [{ urlPattern: 'https://staging.shop.test/**', projectId: 1, projectLabel: 'Shop' }],
      serverMappings: [],
      serverProjects: [],
      serverSyncedAt: 0,
      connectedAs: '',
    });
    await setInstanceApiKey(app, 'pd_desktop');
    await markDesktopApiKey({ url: app, token: 'pd_desktop' });
    const program = (token: string) => {
      const fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
        url.endsWith('/api/health') ? desktopHealth(url, init, token) : new Response('{"items":[]}', { status: 200 }),
      );
      vi.stubGlobal('fetch', fetchMock);
      return fetchMock;
    };
    let fetchMock = program('pd_other');
    const refused = await handleRefreshCatalog({ projectId: 1, force: true }, shopTab as chrome.runtime.MessageSender);
    expect(refused).toEqual({ ok: false, error: t('common_desktopNotProven') });
    expect(await handleListBugReports(shopTab.tab as chrome.tabs.Tab)).toMatchObject({ ok: false });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${app}/api/health`, `${app}/api/health`]);
    expect(local.store[CONNECTION_HEALTH_KEY]).toMatchObject({ instanceUrl: app, outcome: 'unauthorized' });

    fetchMock = program('pd_desktop');
    const answer = await handleRefreshCatalog({ projectId: 1, force: true }, shopTab as chrome.runtime.MessageSender);
    expect(answer).toMatchObject({ ok: true, refreshed: true });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${app}/api/health`,
      `${app}/api/projects/1/test-functions`,
    ]);
    expect(local.store[CONNECTION_HEALTH_KEY]).toMatchObject({ outcome: 'ok' });
  });
});

import { describe, test, expect, vi, afterEach, beforeEach } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  namedRefusal,
  fetchCatalog,
  fetchDesktopHubs,
  fetchLocatorIndex,
  fetchProjects,
  testConnection,
  testDesktop,
} from '../../src/shared/piwi-client';
import { normalizeBaseUrl, projectCatalogUrl, projectLocatorsUrl, testCaseUrl } from '../../src/shared/instance-links';
import { markDesktopApiKey, setInstanceApiKey } from '../../src/shared/connection-settings';
import { clearDesktopSettings, setDesktopSettings } from '../../src/shared/desktop-settings';
import { memoryLocalStorage, memorySecretArea } from './memory-secret-area';
import { desktopHealth } from './desktop-health';
import type * as SecretStore from '../../src/shared/secret-store';
import { wireHeaders } from '../../src/shared/wire-gap.js';
import { t } from '../../src/shared/i18n';

// The extension's IndexedDB, in memory: the client reads the key from it.
const secrets = memorySecretArea();
vi.mock('../../src/shared/secret-store', async (importOriginal) => ({
  ...(await importOriginal<typeof SecretStore>()),
  secretArea: () => secrets,
}));

describe('normalizeBaseUrl', () => {
  test('trims whitespace and a trailing slash', () => {
    expect(normalizeBaseUrl('  https://piwi.example.com/  ')).toBe('https://piwi.example.com');
  });

  test('strips multiple trailing slashes', () => {
    expect(normalizeBaseUrl('https://piwi.example.com///')).toBe('https://piwi.example.com');
  });

  test('leaves an already-clean URL untouched', () => {
    expect(normalizeBaseUrl('https://piwi.example.com')).toBe('https://piwi.example.com');
  });
});

describe('projectCatalogUrl', () => {
  test('builds the dashboard test-functions page URL for a project', () => {
    expect(projectCatalogUrl('https://piwi.example.com', 7)).toBe('https://piwi.example.com/projects/7/test-functions');
  });

  test('normalizes a trailing slash on the instance URL first', () => {
    expect(projectCatalogUrl('https://piwi.example.com/', 7)).toBe(
      'https://piwi.example.com/projects/7/test-functions',
    );
  });
});

describe('dashboard deep links', () => {
  test('projectLocatorsUrl prefills the locators to check, one per line', () => {
    expect(projectLocatorsUrl('https://piwi.example.com/', 3)).toBe('https://piwi.example.com/projects/3/locators');
    expect(projectLocatorsUrl('https://piwi.example.com', 3, ["getByTestId('pay')", "getByText('Pay')"])).toBe(
      `https://piwi.example.com/projects/3/locators?q=${encodeURIComponent("getByTestId('pay')\ngetByText('Pay')")}`,
    );
  });

  test('projectLocatorsUrl names the branch when there is one', () => {
    expect(projectLocatorsUrl('https://piwi.example.com', 3, [], 'feature/x')).toBe(
      'https://piwi.example.com/projects/3/locators?branch=feature%2Fx',
    );
    expect(projectLocatorsUrl('https://piwi.example.com', 3, ["getByText('A')"], '*')).toBe(
      `https://piwi.example.com/projects/3/locators?q=${encodeURIComponent("getByText('A')")}&branch=*`,
    );
  });

  test('testCaseUrl points at the test case page', () => {
    expect(testCaseUrl('https://piwi.example.com/', 42)).toBe('https://piwi.example.com/test-cases/42');
  });
});

describe('responses as the dashboard sends them', () => {
  const settings = {
    instanceUrl: 'https://piwi.example.com',
    projectMappings: [],
    serverMappings: [],
    serverProjects: [],
    serverSyncedAt: 0,
    connectedAs: '',
  };
  const answer = (body: unknown, status = 200) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
      ),
    );
  /** A desktop app holding `token`: it answers the health challenge, and every other request with JSON. */
  const desktopApp = (token: string) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) =>
        url.endsWith('/api/health')
          ? desktopHealth(url, init, token)
          : new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      ),
    );
  const lastCall = () => {
    const calls = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls;
    return calls[calls.length - 1] as [string, RequestInit];
  };

  beforeEach(async () => {
    (globalThis as any).chrome = { storage: { local: memoryLocalStorage().local } };
    secrets.data.clear();
    await setInstanceApiKey('https://piwi.example.com', 'pd_key');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('fetchProjects reads the { items } list the menu endpoint returns', async () => {
    answer({ items: [{ id: 1, name: 'shop', label: null }] });
    expect(await fetchProjects(settings)).toEqual([{ id: 1, name: 'shop', label: null }]);
    answer([{ id: 2, name: 'api', label: 'API' }]);
    expect(await fetchProjects(settings)).toEqual([{ id: 2, name: 'api', label: 'API' }]);
  });

  test('a page in front of the instance saying it is not running is said in Piwi Picker’s words', async () => {
    answer({ statusCode: 503, message: 'Not running.', data: { errorCode: 'INSTANCE_NOT_RUNNING' } }, 503);
    expect(await testConnection(settings)).toEqual({ ok: false, error: t('common_instanceNotRunning') });
    await expect(fetchCatalog(settings, 1)).rejects.toThrow(t('common_instanceNotRunning'));
    await expect(fetchProjects(settings)).rejects.toThrow(t('common_instanceNotRunning'));
    answer({ message: 'Overloaded' }, 503);
    await expect(fetchCatalog(settings, 1)).rejects.toThrow(t('common_catalogFailed', { status: 503 }));
  });

  test('fetchCatalog reads the entries out of { items }', async () => {
    const entry = { id: 5, name: 'login', kind: 'helper' };
    answer({ items: [{ id: 5, name: 'login', entry }] });
    expect(await fetchCatalog(settings, 1)).toEqual([entry]);
    answer({ testFunctions: [{ entry }] });
    expect(await fetchCatalog(settings, 1)).toEqual([entry]);
  });

  test('fetchLocatorIndex sends the API key and returns the index', async () => {
    const index = {
      projectId: 1,
      branch: 'main',
      defaultBranch: 'main',
      branches: [],
      locators: [],
      tests: [],
      truncated: false,
    };
    answer(index);
    expect(await fetchLocatorIndex(settings, 1)).toEqual(index);
    const call = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(call[0]).toBe('https://piwi.example.com/api/projects/1/locator-index');
    expect((call[1] as RequestInit).headers).toEqual({ ...wireHeaders(), 'X-API-Key': 'pd_key' });
  });

  test('fetchLocatorIndex asks for a branch, and reads an index without branches as every branch', async () => {
    answer({
      projectId: 1,
      locators: [
        { locator: "getByText('A')", lastSeenAt: '', uses: [{ test: 0, actions: [], callSites: [], projects: [] }] },
      ],
      tests: [],
      truncated: false,
    });
    const index = await fetchLocatorIndex(settings, 1, 'feature/x');
    const call = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(call[0]).toBe('https://piwi.example.com/api/projects/1/locator-index?branch=feature%2Fx');
    expect(index).toMatchObject({ branch: null, defaultBranch: '', branches: [] });
    expect(index.locators[0]!.uses[0]!.branches).toEqual([]);
  });

  test('the key goes only to the instance it was given for', async () => {
    answer({ items: [] });
    await fetchProjects({ ...settings, instanceUrl: 'https://piwi.example.com/' });
    expect(lastCall()[1].headers).toEqual({ ...wireHeaders(), 'X-API-Key': 'pd_key' });
    // The stored address changed behind the settings page's back: the request goes keyless.
    await fetchProjects({ ...settings, instanceUrl: 'https://elsewhere.example.com' });
    expect(lastCall()[0]).toBe('https://elsewhere.example.com/api/projects/menu');
    expect(lastCall()[1].headers).toEqual(wireHeaders());
  });

  test('a key typed and not kept yet is what Save and test sends', async () => {
    answer({ items: [] });
    expect(await testConnection({ ...settings, instanceUrl: 'https://new.example.com' }, 'pd_typed')).toEqual({
      ok: true,
    });
    expect(lastCall()[1].headers).toEqual({ ...wireHeaders(), 'X-API-Key': 'pd_typed' });
  });

  test('no request to the instance or the desktop app follows a redirect', async () => {
    answer({ items: [] });
    await fetchCatalog(settings, 1);
    expect(lastCall()[1].redirect).toBe('error');
    desktopApp('pd_desktop');
    expect(await testDesktop({ url: 'http://127.0.0.1:4318', token: 'pd_desktop' })).toEqual({ ok: true });
    const calls = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls as Array<[string, RequestInit]>;
    expect(calls.map(([, init]) => init.redirect)).toEqual(['error', 'error']);
    expect(lastCall()[1]).toMatchObject({ headers: { 'x-piwi-token': 'pd_desktop' } });
  });

  test('the desktop token goes only to the app that proves it holds it', async () => {
    // Another program on the port, or an app paired with another token, answers no proof of this one.
    desktopApp('pd_other');
    expect(await testDesktop({ url: 'http://127.0.0.1:4318', token: 'pd_desktop' })).toEqual({
      ok: false,
      error: expect.stringContaining('did not prove'),
    });
    const calls = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls as Array<[string, RequestInit]>;
    expect(calls.map(([url]) => url)).toEqual(['http://127.0.0.1:4318/api/health']);
    expect(JSON.stringify(calls[0]![1].headers)).not.toContain('pd_desktop');
  });

  test('the hub of the desktop app’s runs is asked of the app that proves it holds the token, with it', async () => {
    const desktop = { url: 'http://127.0.0.1:4318', token: 'pd_desktop_token_0123456789' };
    const hub = {
      url: 'ws://localhost:51234/piwi/hub',
      token: 'pd_desktop_token_0123456789',
      pid: 7,
      version: '0.62.0',
      client: 'Piwi desktop app',
      roots: ['/home/me/shop'],
      startedAt: '2026-10-28T10:00:00.000Z',
    };
    const live = (status: number, body: unknown) =>
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) =>
          url.endsWith('/api/health')
            ? desktopHealth(url, init, 'pd_desktop_token_0123456789')
            : new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
        ),
      );
    // A hub named with another token is left out: the app's token goes to its own hub alone.
    live(200, { hubs: [hub, { ...hub, url: 'ws://127.0.0.1:51235/piwi/hub', token: 'someone_elses_token_000' }] });
    expect(await fetchDesktopHubs(desktop)).toEqual({ hubs: [{ ...hub, url: 'ws://127.0.0.1:51234/piwi/hub' }] });
    const calls = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls as Array<[string, RequestInit]>;
    expect(calls.map(([url]) => url)).toEqual([
      'http://127.0.0.1:4318/api/health',
      'http://127.0.0.1:4318/api/desktop/live',
    ]);
    expect(lastCall()[1]).toMatchObject({
      headers: { 'x-piwi-token': 'pd_desktop_token_0123456789' },
      redirect: 'error',
    });

    live(401, { message: 'Desktop access token required' });
    expect(await fetchDesktopHubs(desktop)).toEqual({ failure: 'refused' });
    live(404, { message: 'Not found' });
    expect(await fetchDesktopHubs(desktop)).toEqual({ failure: 'outdated' });
    live(200, { nothing: true });
    expect(await fetchDesktopHubs(desktop)).toEqual({ failure: 'unreachable' });

    // Another program on the port proves nothing and is sent nothing.
    desktopApp('pd_other');
    expect(await fetchDesktopHubs(desktop)).toEqual({ failure: 'unproven' });
    const proved = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls as Array<[string, RequestInit]>;
    expect(proved.map(([url]) => url)).toEqual(['http://127.0.0.1:4318/api/health']);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))),
    );
    expect(await fetchDesktopHubs(desktop)).toEqual({ failure: 'unreachable' });
  });

  test('fetchLocatorIndex explains a rejected key, a missing endpoint and a malformed answer', async () => {
    answer({ message: 'nope' }, 401);
    await expect(fetchLocatorIndex(settings, 1)).rejects.toThrow('rejected the API key');
    answer({ message: 'missing' }, 404);
    await expect(fetchLocatorIndex(settings, 1)).rejects.toThrow('no locator index');
    answer({ unexpected: true });
    await expect(fetchLocatorIndex(settings, 1)).rejects.toThrow('not a locator index');
    answer({ projectId: 1, locators: [{ locator: "getByText('A')" }], tests: [] });
    await expect(fetchLocatorIndex(settings, 1)).rejects.toThrow('not a locator index');
  });

  test('a 403 refuses the key only when it names the key, and else a permission the key’s owner lacks', async () => {
    const forbidden = (message: string, errorCode: string) =>
      answer({ statusCode: 403, message, data: { errorCode } }, 403);
    forbidden('This key belongs to a connected app and serves only that app’s routes', 'APP_KEY_ONLY');
    expect(await testConnection(settings)).toEqual({ ok: false, error: t('common_apiKeyRejected') });
    await expect(fetchProjects(settings)).rejects.toThrow(t('common_apiKeyRejected'));
    await expect(fetchCatalog(settings, 1)).rejects.toThrow(t('common_apiKeyRejected'));
    await expect(fetchLocatorIndex(settings, 1)).rejects.toThrow(t('common_apiKeyRejected'));
    for (const message of ['Insufficient permissions', 'No access to this project']) {
      forbidden(message, 'FORBIDDEN');
      expect(await testConnection(settings)).toEqual({ ok: false, error: t('common_permissionMissing') });
      await expect(fetchProjects(settings)).rejects.toThrow(t('common_permissionMissing'));
      await expect(fetchCatalog(settings, 1)).rejects.toThrow(t('common_permissionMissing'));
      await expect(fetchLocatorIndex(settings, 1)).rejects.toThrow(t('common_permissionMissing'));
    }
    // A 403 with no code of the dashboard's: something else at the address answered.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<h1>Forbidden</h1>', { status: 403 })),
    );
    expect(await testConnection(settings)).toEqual({ ok: false, error: t('common_instanceStatus', { status: 403 }) });
    await expect(fetchCatalog(settings, 1)).rejects.toThrow(t('common_catalogFailed', { status: 403 }));
    await expect(fetchLocatorIndex(settings, 1)).rejects.toThrow(t('common_locatorIndexStatus', { status: 403 }));
  });

  test('an answer that is not JSON, such as a sign-in page, says the instance is not Piwi', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<!doctype html><title>Sign in</title>', { status: 200 })),
    );
    const notPiwi = 'The instance answered with something that is not Piwi';
    await expect(fetchCatalog(settings, 1)).rejects.toThrow(notPiwi);
    await expect(fetchLocatorIndex(settings, 1)).rejects.toThrow(notPiwi);
    expect(await testConnection(settings)).toEqual({ ok: false, error: expect.stringContaining(notPiwi) });
  });

  test('Save and test names a redirect, which no request follows, asking again without the key', async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      if (init.redirect === 'error') throw new TypeError('Failed to fetch');
      return { type: 'opaqueredirect', status: 0 } as Response;
    });
    vi.stubGlobal('fetch', fetchMock);
    expect(await testConnection({ ...settings, instanceUrl: 'http://piwi.example.com' })).toEqual({
      ok: false,
      error: expect.stringContaining('answered with a redirect'),
    });
    expect(fetchMock.mock.calls[1]).toEqual([
      'http://piwi.example.com/api/projects/menu',
      { redirect: 'manual', signal: expect.anything() },
    ]);
    // No answer at all, redirected or not.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    expect(await testConnection(settings)).toEqual({
      ok: false,
      error: expect.stringContaining('could not reach the instance'),
    });
  });
});

describe('the desktop app kept as the instance', () => {
  const APP = 'http://127.0.0.1:4318';
  const TOKEN = 'pd_desktop';
  const settings = {
    instanceUrl: APP,
    projectMappings: [],
    serverMappings: [],
    serverProjects: [],
    serverSyncedAt: 0,
    connectedAs: '',
  };
  /** The program at the app's address: it answers the challenge as the holder of `token`, and anything else with JSON. */
  const programHolding = (token: string) => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
      url.endsWith('/api/health')
        ? desktopHealth(url, init, token)
        : new Response('{"items":[]}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    return () => fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
  };
  const tokenSent = (calls: Array<[string, RequestInit]>) =>
    calls.some(([, init]) => JSON.stringify(init.headers).includes(TOKEN));

  beforeEach(async () => {
    (globalThis as any).chrome = { storage: { local: memoryLocalStorage().local } };
    secrets.data.clear();
    await setDesktopSettings({ url: APP, token: TOKEN });
    await setInstanceApiKey(APP, TOKEN);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('sends its token as the key only once the program at the address proves it holds it', async () => {
    let calls = programHolding(TOKEN);
    expect(await fetchCatalog(settings, 1)).toEqual([]);
    expect(calls().map(([url]) => url)).toEqual([`${APP}/api/health`, `${APP}/api/projects/1/test-functions`]);
    expect(calls()[1]![1].headers).toEqual({ ...wireHeaders(), 'X-API-Key': TOKEN });
    // Every request proves it again, a key typed and not kept yet too.
    calls = programHolding(TOKEN);
    expect(await testConnection(settings, TOKEN)).toEqual({ ok: true });
    expect(calls().map(([url]) => url)).toEqual([`${APP}/api/health`, `${APP}/api/projects/menu`]);
  });

  test('never sends it to another program that took the address', async () => {
    const calls = programHolding('pd_other');
    const notProven = 'did not prove';
    await expect(fetchCatalog(settings, 1)).rejects.toThrow(notProven);
    await expect(fetchLocatorIndex(settings, 1)).rejects.toThrow(notProven);
    await expect(fetchProjects(settings)).rejects.toThrow(notProven);
    expect(await testConnection(settings, TOKEN)).toEqual({ ok: false, error: expect.stringContaining(notProven) });
    expect(calls().length).toBe(4);
    expect(calls().every(([url]) => url === `${APP}/api/health`)).toBe(true);
    expect(tokenSent(calls())).toBe(false);
  });

  test('still proves it once the app is unpaired, or paired again with another token', async () => {
    await markDesktopApiKey({ url: APP, token: TOKEN });
    await clearDesktopSettings();
    let calls = programHolding('pd_other');
    await expect(fetchCatalog(settings, 1)).rejects.toThrow('did not prove');
    expect(tokenSent(calls())).toBe(false);
    await setDesktopSettings({ url: APP, token: 'pd_new' });
    calls = programHolding('pd_new');
    await expect(fetchCatalog(settings, 1)).rejects.toThrow('did not prove');
    expect(tokenSent(calls())).toBe(false);
    // The app still holds the token the instance was kept with.
    calls = programHolding(TOKEN);
    expect(await fetchCatalog(settings, 1)).toEqual([]);
    expect(calls().map(([url]) => url)).toEqual([`${APP}/api/health`, `${APP}/api/projects/1/test-functions`]);
  });

  test('is refused at a loopback name other than the app own address', async () => {
    const calls = programHolding(TOKEN);
    const localhost = { ...settings, instanceUrl: 'http://localhost:4318' };
    expect(await testConnection(localhost, TOKEN)).toEqual({
      ok: false,
      error: expect.stringContaining('did not prove'),
    });
    expect(calls()).toEqual([]);
  });

  test('leaves any other key on a loopback instance as it is', async () => {
    await setInstanceApiKey(APP, 'pd_key');
    const calls = programHolding('pd_other');
    expect(await fetchCatalog(settings, 1)).toEqual([]);
    expect(calls().map(([url]) => url)).toEqual([`${APP}/api/projects/1/test-functions`]);
    expect(calls()[0]![1].headers).toEqual({ ...wireHeaders(), 'X-API-Key': 'pd_key' });
  });
});

describe('a refusal the instance names', () => {
  const refused = (code: string | null) =>
    Response.json(
      { statusCode: 409, message: 'The instance’s own sentence.', data: code ? { errorCode: code } : {} },
      { status: 409 },
    );

  test('is said in Piwi Picker’s words: read-only, or no files while its storage is full', async () => {
    expect(await namedRefusal(refused('READ_ONLY'))).toBe(t('common_instanceReadOnly'));
    expect(await namedRefusal(refused('STORAGE_QUOTA_FILES_REFUSED'))).toBe(t('common_instanceQuotaFiles'));
  });

  test('says that the instance is not running, when a page in front of it answers so', async () => {
    const notRunning = (status: number) =>
      Response.json(
        { statusCode: status, message: 'Not running.', data: { errorCode: 'INSTANCE_NOT_RUNNING' } },
        { status },
      );
    expect(await namedRefusal(notRunning(503))).toBe(t('common_instanceNotRunning'));
    expect(await namedRefusal(notRunning(409))).toBeNull();
    expect(await namedRefusal(notRunning(502))).toBeNull();
  });

  test('leaves any other answer to the caller, its body unread', async () => {
    const duplicate = refused(null);
    expect(await namedRefusal(duplicate)).toBeNull();
    expect(await duplicate.json()).toMatchObject({ message: 'The instance’s own sentence.' });
    expect(await namedRefusal(new Response('Bad gateway', { status: 502 }))).toBeNull();
    const unavailable = new Response('Service unavailable', { status: 503 });
    expect(await namedRefusal(unavailable)).toBeNull();
    expect(await unavailable.text()).toBe('Service unavailable');
  });
});

describe('the requests to the instance', () => {
  test('are never imported by a content script, which would hold the key in the page', () => {
    const contentDir = path.resolve(import.meta.dirname, '..', '..', 'src', 'content');
    const importers = readdirSync(contentDir).filter((file) =>
      /from '\.\.\/shared\/piwi-client\.js'/.test(readFileSync(path.join(contentDir, file), 'utf8')),
    );
    expect(importers).toEqual([]);
  });
});

describe('pairing with an editor by code', () => {
  const base = 'http://127.0.0.1:7247/piwi';
  afterEach(() => vi.unstubAllGlobals());

  test('finds the editors that say what they are, each address once, and nothing else', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === `${base}/hello`) {
        return Response.json({ editor: 'vscode', product: 'Visual Studio Code', windows: ['shop'] });
      }
      if (url === 'http://127.0.0.1:63342/api/piwi/hello') {
        return Response.json({ editor: 'jetbrains', product: 'WebStorm', windows: ['api', 'admin'] });
      }
      // Another program, a JetBrains IDE without Piwi, nothing at all.
      if (url === 'http://127.0.0.1:7248/piwi/hello') return Response.json({ hello: 'world' });
      if (url === 'http://127.0.0.1:63343/api/piwi/hello') return new Response('not found', { status: 404 });
      throw new TypeError('Failed to fetch');
    });
    vi.stubGlobal('fetch', fetchMock);
    const { findEditors } = await import('../../src/shared/piwi-client');
    const found = await findEditors([
      base,
      'http://127.0.0.1:7248/piwi',
      'http://127.0.0.1:7249/piwi',
      'http://127.0.0.1:63342/api/piwi',
      'http://127.0.0.1:63343/api/piwi',
      base,
    ]);
    expect(found).toEqual([
      { editor: 'vscode', product: 'Visual Studio Code', windows: ['shop'], base },
      { editor: 'jetbrains', product: 'WebStorm', windows: ['api', 'admin'], base: 'http://127.0.0.1:63342/api/piwi' },
    ]);
    expect(fetchMock.mock.calls.filter(([url]) => url === `${base}/hello`)).toHaveLength(1);
    for (const [, init] of fetchMock.mock.calls as unknown as Array<[string, RequestInit]>) {
      expect(init.redirect).toBe('error');
    }
  });

  test('starts a request with the browser’s name alone, and polls it to a token proved by the code shown', async () => {
    const { startEditorPairing, pollEditorPairing } = await import('../../src/shared/piwi-client');
    const { editorPairingProof } = await import('@piwitests/core/editor-pairing');
    // The editor makes no code: the one shown here is this page's own.
    const start = { id: '0123456789abcdef', secret: 'f'.repeat(64), interval: 2, expiresIn: 300 };
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'POST' ? Response.json(start, { status: 201 }) : Response.json({ status: 'waiting' }),
    );
    vi.stubGlobal('fetch', fetchMock);
    expect(await startEditorPairing(base, { browser: 'Chrome', os: 'Linux' })).toEqual(start);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${base}/pairings`);
    expect(JSON.parse(String(init.body))).toEqual({ browser: 'Chrome', os: 'Linux' });

    expect(await pollEditorPairing(base, start, 'BCDF-GHJK')).toEqual({ status: 'pending' });
    const [pollUrl, pollInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(pollUrl).toBe(`${base}/pairings/0123456789abcdef`);
    expect(pollInit.headers).toEqual({ 'x-pairing-secret': start.secret });

    const token = 'the-token-0123456789';
    const proof = await editorPairingProof('BCDF-GHJK', start.id, token);
    const answers: Array<[unknown, number]> = [
      [{ status: 'allowed', token, proof }, 200],
      // Another code typed, or another program on the editor's port: the token is dropped.
      [{ status: 'allowed', token, proof: await editorPairingProof('BCDF-GHJL', start.id, token) }, 200],
      [{ status: 'allowed', token }, 200],
      [{ status: 'denied' }, 200],
      [{ status: 'claimed' }, 200],
      [{ error: 'gone' }, 404],
    ];
    const expected = [
      { status: 'approved', apiKey: token, user: null },
      { status: 'wrong-code' },
      { status: 'wrong-code' },
      { status: 'denied' },
      { status: 'expired' },
      { status: 'expired' },
    ];
    for (const [i, [body, status]] of answers.entries()) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json(body, { status })),
      );
      expect(await pollEditorPairing(base, start, 'bcdf ghjk')).toEqual(expected[i]);
    }
  });

  test('says why a request could not start', async () => {
    const { startEditorPairing } = await import('../../src/shared/piwi-client');
    const client = { browser: 'Chrome', os: 'Linux' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ error: 'too many' }, { status: 429 })),
    );
    await expect(startEditorPairing(base, client)).rejects.toThrow('Three pairing requests wait in the editor already');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('not found', { status: 404 })),
    );
    await expect(startEditorPairing(base, client)).rejects.toThrow('cannot pair by code');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ id: 'nope', secret: 's' }, { status: 201 })),
    );
    await expect(startEditorPairing(base, client)).rejects.toThrow('cannot pair by code');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    await expect(startEditorPairing(base, client)).rejects.toThrow('stopped answering');
  });
});

import { generateKeyPairSync, verify } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  checkRunPublisher,
  clearGithubAppTokens,
  githubAppConfig,
  githubAppInstallationToken,
  githubAppJwt,
  githubAppProvider,
  githubAppStatus,
  renewedAppProvider,
} from '../../server/utils/scm/github-app';
import { GitHubProvider, type ScmCheckRun } from '../../server/utils/scm/GitHubProvider';
import { scmProviderForUrl } from '../../server/utils/scm';
import { detectScmHost, githubApiBase } from '#shared/scm-urls';
import type { CheckAnnotation } from '#shared/pr-feedback';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const CONFIG = { appId: '123', privateKey: PEM, host: 'github.com' };

interface Call {
  method: string;
  url: string;
  body: unknown;
}

/** A fetch answering from `routes` by method and URL prefix, recording every call. */
function fakeFetch(routes: Array<[method: string, prefix: string, answer: () => Response]>) {
  const calls: Call[] = [];
  const impl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const route = routes.find(([m, prefix]) => m === method && url.startsWith(prefix));
    return route ? route[2]() : new Response('not found', { status: 404 });
  });
  return { calls, impl: impl as unknown as typeof fetch };
}

const json =
  (body: unknown, status = 200) =>
  () =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function installedRoutes(expiresAt: string, token = 'ghs_installation') {
  return [
    ['GET', 'https://api.github.com/repos/acme/shop/installation', json({ id: 77 })],
    ['POST', 'https://api.github.com/app/installations/77/access_tokens', json({ token, expires_at: expiresAt })],
  ] as Array<[string, string, () => Response]>;
}

beforeEach(() => clearGithubAppTokens());

afterEach(() => {
  delete process.env.PIWI_GITHUB_APP_ID;
  delete process.env.PIWI_GITHUB_APP_PRIVATE_KEY;
  delete process.env.PIWI_GITHUB_APP_HOST;
  delete process.env.PIWI_SCM_GITHUB_HOSTS;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('githubAppConfig', () => {
  test('is null unless both the id and the key are set', () => {
    expect(githubAppConfig({})).toBeNull();
    expect(githubAppConfig({ PIWI_GITHUB_APP_ID: '1' })).toBeNull();
    expect(githubAppConfig({ PIWI_GITHUB_APP_PRIVATE_KEY: PEM })).toBeNull();
  });

  test('reads a key pasted on one line with \\n escapes, on github.com by default', () => {
    const oneLine = PEM.trim().replace(/\n/g, '\\n');
    expect(githubAppConfig({ PIWI_GITHUB_APP_ID: ' 123 ', PIWI_GITHUB_APP_PRIVATE_KEY: oneLine })).toEqual({
      appId: '123',
      privateKey: PEM.trim(),
      host: 'github.com',
    });
  });

  test('takes a GitHub Enterprise host only when PIWI_SCM_GITHUB_HOSTS lists it', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const env = { PIWI_GITHUB_APP_ID: '1', PIWI_GITHUB_APP_PRIVATE_KEY: PEM, PIWI_GITHUB_APP_HOST: 'GHE.Example.com' };
    expect(githubAppConfig(env)).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('PIWI_SCM_GITHUB_HOSTS'));
    process.env.PIWI_SCM_GITHUB_HOSTS = 'ghe.example.com';
    expect(githubAppConfig(env)?.host).toBe('ghe.example.com');
  });

  test('the settings page learns whether an App is configured, and its host, never its id or key', () => {
    expect(githubAppStatus()).toEqual({ configured: false, host: null, unlistedHost: null });
    process.env.PIWI_GITHUB_APP_ID = '123';
    process.env.PIWI_GITHUB_APP_PRIVATE_KEY = PEM;
    expect(githubAppStatus()).toEqual({ configured: true, host: 'github.com', unlistedHost: null });
  });

  test('the settings page names an App host PIWI_SCM_GITHUB_HOSTS does not list', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.PIWI_GITHUB_APP_ID = '123';
    process.env.PIWI_GITHUB_APP_PRIVATE_KEY = PEM;
    process.env.PIWI_GITHUB_APP_HOST = 'GitHub.Example.com';
    expect(githubAppStatus()).toEqual({ configured: false, host: null, unlistedHost: 'github.example.com' });
  });
});

describe('githubAppJwt', () => {
  test('signs an RS256 token issued a minute back and valid nine minutes', () => {
    const now = Date.UTC(2026, 0, 1);
    const [header, payload, signature] = githubAppJwt('123', PEM, now).split('.');
    expect(JSON.parse(Buffer.from(header!, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(JSON.parse(Buffer.from(payload!, 'base64url').toString())).toEqual({
      iat: now / 1000 - 60,
      exp: now / 1000 + 540,
      iss: '123',
    });
    expect(
      verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature!, 'base64url')),
    ).toBe(true);
  });
});

describe('githubAppInstallationToken', () => {
  test('asks for a token narrowed to the repository, and keeps it until five minutes before it expires', async () => {
    let now = Date.UTC(2026, 0, 1);
    const expires = new Date(now + 60 * 60_000).toISOString();
    const { calls, impl } = fakeFetch(installedRoutes(expires));
    expect(await githubAppInstallationToken(CONFIG, 'acme/shop', impl, () => now)).toEqual({
      token: 'ghs_installation',
      renewAt: now + 55 * 60_000,
    });
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST']);
    expect(calls[1]!.body).toEqual({ repositories: ['shop'] });

    now += 54 * 60_000;
    await githubAppInstallationToken(CONFIG, 'acme/shop', impl, () => now);
    expect(calls).toHaveLength(2);

    now += 2 * 60_000;
    await githubAppInstallationToken(CONFIG, 'acme/shop', impl, () => now);
    expect(calls).toHaveLength(4);
  });

  test('asks once for calls made together', async () => {
    const now = Date.UTC(2026, 0, 1);
    const { calls, impl } = fakeFetch(installedRoutes(new Date(now + 3_600_000).toISOString()));
    const results = await Promise.all([
      githubAppInstallationToken(CONFIG, 'acme/shop', impl, () => now),
      githubAppInstallationToken(CONFIG, 'Acme/Shop', impl, () => now),
    ]);
    expect(results.map((r) => r.token)).toEqual(['ghs_installation', 'ghs_installation']);
    expect(calls).toHaveLength(2);
  });

  test('keeps a repository the App is not installed on for five minutes', async () => {
    let now = Date.UTC(2026, 0, 1);
    const { calls, impl } = fakeFetch([]);
    expect(await githubAppInstallationToken(CONFIG, 'acme/other', impl, () => now)).toMatchObject({
      token: null,
      reason: 'the GitHub App is not installed on acme/other',
    });
    now += 4 * 60_000;
    await githubAppInstallationToken(CONFIG, 'acme/other', impl, () => now);
    expect(calls).toHaveLength(1);
    now += 2 * 60_000;
    await githubAppInstallationToken(CONFIG, 'acme/other', impl, () => now);
    expect(calls).toHaveLength(2);
  });

  test('calls a GitHub Enterprise host on its own API', async () => {
    const { calls, impl } = fakeFetch([]);
    await githubAppInstallationToken({ ...CONFIG, host: 'ghe.example.com' }, 'acme/shop', impl);
    expect(calls[0]!.url).toBe('https://ghe.example.com/api/v3/repos/acme/shop/installation');
  });

  test('refuses a key that cannot sign without calling the host', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { calls, impl } = fakeFetch([]);
    const result = await githubAppInstallationToken({ ...CONFIG, privateKey: 'not a key' }, 'acme/shop', impl);
    expect(result.token).toBeNull();
    expect(calls).toHaveLength(0);
  });
});

describe('githubAppProvider', () => {
  beforeEach(() => {
    process.env.PIWI_GITHUB_APP_ID = '123';
    process.env.PIWI_GITHUB_APP_PRIVATE_KEY = PEM;
  });

  test('posts as the App on a repository it is installed on', async () => {
    const { impl } = fakeFetch(installedRoutes(new Date(Date.now() + 3_600_000).toISOString()));
    vi.stubGlobal('fetch', impl);
    const provider = await githubAppProvider('https://github.com/acme/shop.git');
    expect(provider).toBeInstanceOf(GitHubProvider);
    expect(provider!.postsAsApp).toBe(true);
    expect(checkRunPublisher(provider)).toBe(provider);
  });

  test('is null on another host than the App, and on a repository it is not installed on', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { calls, impl } = fakeFetch([]);
    vi.stubGlobal('fetch', impl);
    expect(await githubAppProvider('https://gitlab.com/acme/shop')).toBeNull();
    expect(calls).toHaveLength(0);
    expect(await githubAppProvider('https://github.com/acme/not-installed')).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('not installed on acme/not-installed'));
  });

  test('a provider opened with a credential publishes no check run', () => {
    expect(checkRunPublisher(new GitHubProvider('acme/shop', 'ghp_token'))).toBeNull();
    expect(checkRunPublisher(null)).toBeNull();
  });
});

describe('renewedAppProvider', () => {
  beforeEach(() => {
    process.env.PIWI_GITHUB_APP_ID = '123';
    process.env.PIWI_GITHUB_APP_PRIVATE_KEY = PEM;
  });

  test('gives a provider kept past its renewal time a new token for the same repository', async () => {
    const { calls, impl } = fakeFetch(installedRoutes(new Date(Date.now() + 3_600_000).toISOString(), 'ghs_new'));
    vi.stubGlobal('fetch', impl);
    const kept = new GitHubProvider('acme/shop', 'ghs_old').asApp(Date.now() - 1);
    const renewed = await renewedAppProvider(kept);
    expect(renewed).not.toBe(kept);
    expect(checkRunPublisher(renewed)).toBe(renewed);
    expect((renewed as GitHubProvider).repoPath).toBe('acme/shop');
    expect((renewed as GitHubProvider).appRenewAt).toBeGreaterThan(Date.now());
    expect(calls.map((call) => call.method)).toEqual(['GET', 'POST']);
  });

  test('keeps a provider whose token is not due, and one opened with a credential', async () => {
    const { calls, impl } = fakeFetch([]);
    vi.stubGlobal('fetch', impl);
    const fresh = new GitHubProvider('acme/shop', 'ghs_token').asApp(Date.now() + 60_000);
    expect(await renewedAppProvider(fresh)).toBe(fresh);
    const credential = new GitHubProvider('acme/shop', 'ghp_token');
    expect(await renewedAppProvider(credential)).toBe(credential);
    expect(calls).toHaveLength(0);
  });

  test('keeps the provider when GitHub refuses a new token', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { impl } = fakeFetch([]);
    vi.stubGlobal('fetch', impl);
    const kept = new GitHubProvider('acme/shop', 'ghs_old').asApp(Date.now() - 1);
    expect(await renewedAppProvider(kept)).toBe(kept);
  });
});

describe('publishCheckRun', () => {
  const check = (annotations: CheckAnnotation[] = []): ScmCheckRun => ({
    name: 'Piwi',
    status: 'completed',
    conclusion: 'failure',
    externalId: '42',
    detailsUrl: 'https://piwi.example.com/test-runs/42',
    output: { title: '118 passed, 2 failed', summary: 'summary' },
    annotations,
  });
  const annotation = (i: number): CheckAnnotation => ({
    path: 'tests/a.spec.ts',
    start_line: i + 1,
    end_line: i + 1,
    annotation_level: 'failure',
    title: `test ${i}`,
    message: 'failed',
  });
  const SHA = 'a'.repeat(40);

  test('creates the check run, then sends the annotations past the first 50 in more updates', async () => {
    const { calls, impl } = fakeFetch([
      ['GET', `https://api.github.com/repos/acme/shop/commits/${SHA}/check-runs`, json({ check_runs: [] })],
      ['POST', 'https://api.github.com/repos/acme/shop/check-runs', json({ id: 9001 }, 201)],
      ['PATCH', 'https://api.github.com/repos/acme/shop/check-runs/9001', json({ id: 9001 })],
    ]);
    vi.stubGlobal('fetch', impl);
    const provider = new GitHubProvider('acme/shop', 'ghs_installation').asApp();
    const annotations = Array.from({ length: 120 }, (_, i) => annotation(i));
    expect(await provider.publishCheckRun(SHA, check(annotations), null)).toBe('9001');
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST', 'PATCH', 'PATCH']);
    const sent = calls
      .slice(1)
      .map((c) => (c.body as { output: { annotations?: unknown[] } }).output.annotations?.length);
    expect(sent).toEqual([50, 50, 20]);
    expect(calls[1]!.body).toMatchObject({ head_sha: SHA, name: 'Piwi', external_id: '42', conclusion: 'failure' });
  });

  test('updates the check run it is given, or the one on the commit carrying the run id', async () => {
    const { calls, impl } = fakeFetch([
      [
        'GET',
        `https://api.github.com/repos/acme/shop/commits/${SHA}/check-runs`,
        json({
          check_runs: [
            { id: 5, external_id: '41' },
            { id: 6, external_id: '42' },
          ],
        }),
      ],
      ['PATCH', 'https://api.github.com/repos/acme/shop/check-runs/', json({})],
    ]);
    vi.stubGlobal('fetch', impl);
    const provider = new GitHubProvider('acme/shop', 'ghs_installation').asApp();
    expect(await provider.publishCheckRun(SHA, check(), '9001')).toBe('9001');
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'PATCH https://api.github.com/repos/acme/shop/check-runs/9001',
    ]);
    expect(await provider.publishCheckRun(SHA, check(), null)).toBe('6');
  });

  test('a provider opened with a credential sends nothing', async () => {
    const { calls, impl } = fakeFetch([]);
    vi.stubGlobal('fetch', impl);
    expect(await new GitHubProvider('acme/shop', 'ghp_token').publishCheckRun(SHA, check(), null)).toBeNull();
    expect(calls).toHaveLength(0);
  });
});

describe('the summary comment', () => {
  const MARKER = '<!-- piwi-dashboard:run-summary project=3 -->';
  const LEGACY = '<!-- piwi-dashboard:run-summary -->';

  function commentRoutes(pages: Array<Array<{ id: number; body: string }>>) {
    const list = (page: number) => () => new Response(JSON.stringify(pages[page - 1] ?? []), { status: 200 });
    return [
      ...pages.map(
        (_, i) =>
          [
            'GET',
            `https://api.github.com/repos/acme/shop/issues/5/comments?per_page=100&page=${i + 1}`,
            list(i + 1),
          ] as [string, string, () => Response],
      ),
      ['PATCH', 'https://api.github.com/repos/acme/shop/issues/comments/', json({ id: 1 })],
      ['POST', 'https://api.github.com/repos/acme/shop/issues/5/comments', json({ id: 999 }, 201)],
    ] as Array<[string, string, () => Response]>;
  }

  test('takes over the comment Piwi posted before each project had its own', async () => {
    const { calls, impl } = fakeFetch(
      commentRoutes([
        [
          { id: 10, body: 'a person writes' },
          { id: 11, body: `${LEGACY}\n### Piwi` },
        ],
      ]),
    );
    vi.stubGlobal('fetch', impl);
    const provider = new GitHubProvider('acme/shop', 'tok');
    expect(await provider.postPullRequestComment(5, MARKER, `${MARKER}\nbody`, LEGACY)).toEqual({ id: '1' });
    expect(calls.at(-1)).toMatchObject({
      method: 'PATCH',
      url: 'https://api.github.com/repos/acme/shop/issues/comments/11',
    });
  });

  test('edits its own comment over the one to adopt, on a later page too', async () => {
    const page1 = [
      { id: 11, body: LEGACY },
      ...Array.from({ length: 99 }, (_, i) => ({ id: 100 + i, body: 'chatter' })),
    ];
    const { calls, impl } = fakeFetch(commentRoutes([page1, [{ id: 12, body: `${MARKER}\nold` }]]));
    vi.stubGlobal('fetch', impl);
    await new GitHubProvider('acme/shop', 'tok').postPullRequestComment(5, MARKER, `${MARKER}\nnew`, LEGACY);
    expect(calls.at(-1)).toMatchObject({
      method: 'PATCH',
      url: 'https://api.github.com/repos/acme/shop/issues/comments/12',
    });
  });

  test('posts a new comment beside another project’s and a suite’s', async () => {
    const { calls, impl } = fakeFetch(
      commentRoutes([
        [
          { id: 20, body: '<!-- piwi-dashboard:run-summary project=30 -->' },
          { id: 21, body: '<!-- piwi-dashboard:run-summary project=3 suite=smoke -->' },
        ],
      ]),
    );
    vi.stubGlobal('fetch', impl);
    await new GitHubProvider('acme/shop', 'tok').postPullRequestComment(5, MARKER, `${MARKER}\nbody`, LEGACY);
    expect(calls.at(-1)).toMatchObject({
      method: 'POST',
      url: 'https://api.github.com/repos/acme/shop/issues/5/comments',
    });
  });
});

describe('GitHub Enterprise', () => {
  test('calls a server on /api/v3 and a data-residency host on its api. subdomain', () => {
    expect(githubApiBase('github.com')).toBe('https://api.github.com');
    expect(githubApiBase('ghe.example.com')).toBe('https://ghe.example.com/api/v3');
    expect(githubApiBase('acme.ghe.com')).toBe('https://api.acme.ghe.com');
  });

  test('links a host whose name says GitHub', () => {
    process.env.PIWI_SCM_GITHUB_HOSTS = 'github.corp.example';
    const sha = 'a'.repeat(40);
    expect(scmProviderForUrl('https://github.corp.example/acme/shop', 'tok')!.commitUrl(sha)).toBe(
      `https://github.corp.example/acme/shop/commit/${sha}`,
    );
    expect(detectScmHost('https://github.example.com/acme/shop')).toBe('github');
    expect(detectScmHost('https://acme.ghe.com/acme/shop')).toBe('github');
    expect(detectScmHost('https://gitlab.github-corp.example/acme/shop')).toBe('gitlab');
  });

  test('keeps an Enterprise repository’s cached reads apart from a github.com one of the same name', async () => {
    const files: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        files.push(String(input));
        return new Response(JSON.stringify({ default_branch: String(input).includes('corp') ? 'trunk' : 'main' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );
    expect(await new GitHubProvider('acme/cache-split', null, 'github.corp.example').getDefaultBranch()).toBe('trunk');
    expect(await new GitHubProvider('acme/cache-split', null).getDefaultBranch()).toBe('main');
    expect(files).toHaveLength(2);
  });
});

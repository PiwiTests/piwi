/**
 * Pull-request feedback through a GitHub App: the App's id and private key
 * (`PIWI_GITHUB_APP_ID`, `PIWI_GITHUB_APP_PRIVATE_KEY`) sign a short-lived
 * JWT, which asks the host for an installation token narrowed to one
 * repository. Statuses, comments and check runs then post as the App (shown
 * as `<app>[bot]`), and only an App may publish a check run.
 *
 * The App lives on one host: github.com, or the GitHub Enterprise host
 * `PIWI_GITHUB_APP_HOST` names, which `PIWI_SCM_GITHUB_HOSTS` must list. The
 * JWT goes to that host's API alone, and only for the project's pinned
 * repository (`createFeedbackProvider`).
 */
import { sign } from 'node:crypto';
import { GitHubProvider } from './GitHubProvider';
import { githubApiBase } from '#shared/scm-urls';
import { configuredGithubHosts } from './github-hosts';
import { FETCH_TIMEOUT_MS } from './ScmProvider';

/** An installation token is renewed this long before it expires. */
const RENEW_BEFORE_MS = 5 * 60_000;
/** A repository the App is not installed on is asked about again after this long. */
const NOT_INSTALLED_MS = 5 * 60_000;

export interface GithubAppConfig {
  appId: string;
  privateKey: string;
  host: string;
}

/** What pull-request feedback does with an installation token, by GitHub permission. */
const FEEDBACK_PERMISSIONS = {
  metadata: 'read',
  checks: 'write',
  statuses: 'write',
  pull_requests: 'write',
  issues: 'write',
} as const;

/**
 * The permissions an installation token is asked for: those of {@link FEEDBACK_PERMISSIONS} the installation grants,
 * since GitHub refuses a token with one it does not. Undefined when GitHub did not list what it grants.
 */
function tokenPermissions(granted: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!granted) return undefined;
  return Object.fromEntries(
    Object.entries(FEEDBACK_PERMISSIONS)
      .filter(([name]) => granted[name])
      .map(([name, access]) => [name, granted[name] === 'read' ? 'read' : access]),
  );
}

const warned = new Set<string>();
function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(message);
}

/**
 * The GitHub App the instance posts through, or null when none is configured
 * or its host is neither github.com nor a host of `PIWI_SCM_GITHUB_HOSTS`. A
 * key pasted on one line with `\n` escapes is read as the PEM it stands for.
 */
export function githubAppConfig(env: NodeJS.ProcessEnv = process.env): GithubAppConfig | null {
  const appId = env.PIWI_GITHUB_APP_ID?.trim();
  const privateKey = env.PIWI_GITHUB_APP_PRIVATE_KEY?.trim().replace(/\\n/g, '\n');
  if (!appId || !privateKey) return null;
  const host = env.PIWI_GITHUB_APP_HOST?.trim().toLowerCase() || 'github.com';
  if (host !== 'github.com' && !configuredGithubHosts().has(host)) {
    warnOnce(
      `host:${host}`,
      `[scm] PIWI_GITHUB_APP_HOST names ${host}, which PIWI_SCM_GITHUB_HOSTS does not list, so the GitHub App is not used.`,
    );
    return null;
  }
  return { appId, privateKey, host };
}

function base64Url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

/**
 * The JWT a GitHub App authenticates with: RS256, issued a minute in the past
 * (for clock drift) and valid nine minutes, under GitHub's ten.
 */
export function githubAppJwt(appId: string, privateKey: string, nowMs: number = Date.now()): string {
  const now = Math.floor(nowMs / 1000);
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }));
  const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey);
  return `${header}.${payload}.${base64Url(signature)}`;
}

type CachedToken =
  | { token: string; renewAt: number; appSlug: string | null }
  | { token: null; renewAt: number; reason: string };

/** Installation tokens by host and repository, and the repositories the App is not installed on. */
const tokens = new Map<string, CachedToken>();
const inFlight = new Map<string, Promise<CachedToken>>();

/** Forget every cached installation token (tests). */
export function clearGithubAppTokens(): void {
  tokens.clear();
  inFlight.clear();
}

/**
 * An installation token for `repoPath` (`owner/name`), narrowed to it and to
 * the permissions pull-request feedback uses, with the App's name, or null with the reason when the App is not installed there or the host
 * refused. Kept until five minutes before it expires; a refusal is kept five
 * minutes.
 */
export async function githubAppInstallationToken(
  config: GithubAppConfig,
  repoPath: string,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
): Promise<{ token: string; renewAt: number; appSlug: string | null } | { token: null; reason: string }> {
  const key = `${config.host}/${repoPath.toLowerCase()}`;
  const cached = tokens.get(key);
  if (cached && cached.renewAt > now()) return cached;
  let pending = inFlight.get(key);
  if (!pending) {
    pending = requestInstallationToken(config, repoPath, fetchImpl, now)
      .then((result) => {
        tokens.set(key, result);
        return result;
      })
      .finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }
  return pending;
}

async function requestInstallationToken(
  config: GithubAppConfig,
  repoPath: string,
  fetchImpl: typeof fetch,
  now: () => number,
): Promise<CachedToken> {
  const api = githubApiBase(config.host);
  const refused = (reason: string): CachedToken => ({ token: null, renewAt: now() + NOT_INSTALLED_MS, reason });
  let jwt: string;
  try {
    jwt = githubAppJwt(config.appId, config.privateKey, now());
  } catch {
    warnOnce('key', '[scm] PIWI_GITHUB_APP_PRIVATE_KEY is not a PEM private key, so the GitHub App is not used.');
    return refused('the GitHub App key could not sign');
  }
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'piwi-dashboard',
    Authorization: `Bearer ${jwt}`,
  };
  try {
    const installation = await fetchImpl(`${api}/repos/${repoPath}/installation`, {
      headers,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (installation.status === 404) return refused(`the GitHub App is not installed on ${repoPath}`);
    if (!installation.ok) return refused(`GitHub answered ${installation.status} for the App's installation`);
    const {
      id,
      app_slug: appSlug,
      permissions: granted,
    } = (await installation.json()) as { id?: number; app_slug?: string; permissions?: Record<string, string> };
    if (typeof id !== 'number') return refused('GitHub named no installation for the App');
    const name = repoPath.split('/')[1] ?? '';
    const res = await fetchImpl(`${api}/app/installations/${id}/access_tokens`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ repositories: [name], permissions: tokenPermissions(granted) }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return refused(`GitHub answered ${res.status} for the App's installation token`);
    const body = (await res.json()) as { token?: string; expires_at?: string };
    const expiresAt = Date.parse(body.expires_at ?? '');
    if (!body.token || !Number.isFinite(expiresAt)) return refused('GitHub returned no installation token');
    return { token: body.token, renewAt: expiresAt - RENEW_BEFORE_MS, appSlug: appSlug ?? null };
  } catch {
    return refused('GitHub could not be reached for the App');
  }
}

/**
 * The GitHub App's provider for a pinned repository: null when no App is
 * configured, the repository is on another host than the App's, or the App is
 * not installed on it (logged once per repository).
 */
export async function githubAppProvider(repositoryUrl: string): Promise<GitHubProvider | null> {
  const config = githubAppConfig();
  if (!config) return null;
  let host: string;
  let repoPath: string;
  try {
    const url = new URL(repositoryUrl);
    host = url.hostname.toLowerCase();
    repoPath = url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  } catch {
    return null;
  }
  if (host !== config.host || repoPath.split('/').length !== 2) return null;
  const result = await githubAppInstallationToken(config, repoPath);
  if (result.token === null) {
    warnOnce(
      `repo:${host}/${repoPath}`,
      `[scm] ${result.reason}: pull-request feedback posts with the project's credential.`,
    );
    return null;
  }
  return new GitHubProvider(repoPath, result.token, host).asApp(result.renewAt, result.appSlug);
}

/**
 * The provider with its GitHub App token renewed once due (`githubAppInstallationToken` renews five minutes before
 * expiry), for a target kept as long as a run lasts: a new provider for the same repository. Any other provider, or
 * one whose token cannot be renewed, is returned as it is.
 */
export async function renewedAppProvider<P>(provider: P, now: () => number = Date.now): Promise<P | GitHubProvider> {
  const app = checkRunPublisher(provider);
  if (!app || app.appRenewAt > now()) return provider;
  const config = githubAppConfig();
  if (!config || config.host !== app.host) return provider;
  const result = await githubAppInstallationToken(config, app.repoPath, fetch, now);
  if (result.token === null) return provider;
  return new GitHubProvider(app.repoPath, result.token, app.host).asApp(result.renewAt, result.appSlug);
}

/** The provider as a check run publisher: a GitHub provider carrying a GitHub App's token, else null. */
export function checkRunPublisher(provider: unknown): GitHubProvider | null {
  return provider instanceof GitHubProvider && provider.postsAsApp ? provider : null;
}

/** What the settings page shows of the GitHub App. */
export interface GithubAppStatus {
  configured: boolean;
  host: string | null;
  /** The host `PIWI_GITHUB_APP_HOST` names when `PIWI_SCM_GITHUB_HOSTS` does not list it, which keeps the App unused. */
  unlistedHost: string | null;
}

/** Whether a GitHub App is configured, and its host, for the settings page: never its id or key. */
export function githubAppStatus(env: NodeJS.ProcessEnv = process.env): GithubAppStatus {
  const config = githubAppConfig(env);
  if (config) return { configured: true, host: config.host, unlistedHost: null };
  const credentialsSet = !!env.PIWI_GITHUB_APP_ID?.trim() && !!env.PIWI_GITHUB_APP_PRIVATE_KEY?.trim();
  const named = credentialsSet ? env.PIWI_GITHUB_APP_HOST?.trim().toLowerCase() : '';
  return { configured: false, host: null, unlistedHost: named || null };
}

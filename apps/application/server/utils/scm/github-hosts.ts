/**
 * GitHub Enterprise hosts Piwi may call, from `PIWI_SCM_GITHUB_HOSTS`
 * (comma-separated host names). `github.com` needs no entry.
 */
export function configuredGithubHosts(): Set<string> {
  return new Set(
    (process.env.PIWI_SCM_GITHUB_HOSTS ?? '')
      .split(',')
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  );
}

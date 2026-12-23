/**
 * This instance's public address, from `PIWI_SITE_URL`: without the spaces around it or a trailing slash, null when it
 * is unset, as in the demo. The one place that reads the variable once the server runs (`tests/unit/site-url.test.ts`).
 */
export function publicSiteUrl(): string | null {
  const url = typeof process === 'undefined' ? '' : (process.env.PIWI_SITE_URL ?? '');
  return url.trim().replace(/\/+$/, '') || null;
}

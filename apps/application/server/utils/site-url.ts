import { publicSiteUrl } from '#shared/site-url';

/** The dashboard's address when `PIWI_SITE_URL` is unset: the port the server listens on by default. */
export const DEFAULT_SITE_URL = 'http://localhost:3000';

/**
 * The dashboard's public address, without a trailing slash, which every link
 * in a message sent outside it (an email, a chat message, a quality report)
 * starts with: `PIWI_SITE_URL`, which the server's environment shim also fills
 * from `NUXT_PUBLIC_SITE_URL` and on Fly.io, else `DEFAULT_SITE_URL`.
 */
export function siteBaseUrl(): string {
  return publicSiteUrl() ?? DEFAULT_SITE_URL;
}

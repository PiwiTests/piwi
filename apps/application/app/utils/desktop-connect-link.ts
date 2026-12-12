/**
 * The team instance's origin a `piwi://connect?instance=<origin>` link carries: the run dialog writes the link with
 * it, and the desktop shell opens Settings → Team instance with `?connect=<origin>`, which any link can open with any
 * query, so the page reads it again here. An `http` or `https` origin, with no credentials, path, query or fragment,
 * or nothing. It only fills in the address: the person connects with **Connect**, and signs in on the instance's page.
 */
export function connectLinkInstance(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 500 || value !== value.trim()) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || value.endsWith('#'))
    return null;
  return url.origin;
}

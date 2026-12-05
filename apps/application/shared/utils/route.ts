/**
 * Route normalization. The pure implementations live in `@piwitests/core`
 * (shared with the reporter and the browser extension); this file re-exports
 * them so app/server/demo code keeps importing `#shared/utils/route`.
 */
import { normalizeRoute, requestRouteKey } from '@piwitests/core/page-key';

export { normalizeRoute, requestRouteKey };

/** The route a stored request groups under: its normalized URL, else its raw URL normalized, else its method. */
export function storedRequestRoute(r: { method: string; url: string | null; normalizedUrl: string | null }): string {
  return r.normalizedUrl ?? (r.url ? normalizeRoute(r.url) : r.method);
}

/** Whether a stored request counts as an error: an error status, or no response (status 0). */
export function isErrorRequestStatus(status: number | null): boolean {
  const s = status ?? 0;
  return s >= 400 || s <= 0;
}

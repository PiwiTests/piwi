/**
 * The open pages of a watched lane's test (`LanePage`), as a row of them names each: the desktop window's lane view
 * and, through the editor service, both editors' worker panels.
 */
import type { LanePage } from '@piwitests/core/run-channel';

/** How long a page's name is, at most (`lanePageName`). */
const MAX_LANE_PAGE_NAME = 48;

/**
 * A page's name: an address of the web by its host and path, any other (`about:blank`, `data:`) as it reads, cut to
 * `MAX_LANE_PAGE_NAME` characters.
 */
export function lanePageName(page: Pick<LanePage, 'url'>): string {
  let name = page.url;
  try {
    const url = new URL(page.url);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      name = url.host + (url.pathname === '/' ? '' : url.pathname);
    }
  } catch {
    // An address `URL` cannot read shows as it reads.
  }
  return name.length > MAX_LANE_PAGE_NAME ? `${name.slice(0, MAX_LANE_PAGE_NAME - 1)}…` : name;
}

/** A page's viewport (`1280×720`); null for a page without one. */
export function lanePageSize(page: Pick<LanePage, 'width' | 'height'>): string | null {
  return page.width && page.height ? `${page.width}×${page.height}` : null;
}

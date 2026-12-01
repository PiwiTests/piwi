import type { GuideAnchor } from '#shared/guide-anchors/index.mjs';

export { revealQuery, routeOnPage, stopRoute } from '#shared/guide-stops';

/** The selector of the element a guide anchor names. */
export function anchorSelector(id: string): string {
  return `[data-tour="${id}"]`;
}

/**
 * The first element `selector` matches that the page shows, else the first it
 * matches: a block rendered once per width range (one copy hidden in CSS)
 * names the copy on screen.
 */
export function queryShown(selector: string): Element | null {
  const matches = document.querySelectorAll(selector);
  for (const element of matches) if (element.getClientRects().length > 0) return element;
  return matches[0] ?? null;
}

/** The element of the anchor `id` the page shows (see `queryShown`). */
export function findAnchor(id: string): Element | null {
  return queryShown(anchorSelector(id));
}

/**
 * Whether an anchor sits in a layer its reveal opens: a popover, a menu, a
 * drawer or a modal, whose opener an `open` step clicks.
 */
export function opensLayer(anchor: GuideAnchor | undefined): boolean {
  return anchor?.reveal?.some((step) => 'open' in step) ?? false;
}

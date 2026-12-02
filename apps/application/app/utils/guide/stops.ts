import type { GuideAnchor } from '#shared/guide-anchors/index.mjs';

export { revealQuery, routeOnPage, stopRoute } from '#shared/guide-stops';

/** The selector of the element a guide anchor names. */
export function anchorSelector(id: string): string {
  return `[data-tour="${id}"]`;
}

/**
 * The element `selector` matches that the page shows: a block rendered once
 * per width range (one copy hidden in CSS) names the copy on screen, and none
 * while every copy is hidden. A lone match is returned shown or not.
 */
export function queryShown(selector: string): Element | null {
  const matches = document.querySelectorAll(selector);
  if (matches.length === 1) return matches[0]!;
  for (const element of matches) if (element.getClientRects().length > 0) return element;
  return null;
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

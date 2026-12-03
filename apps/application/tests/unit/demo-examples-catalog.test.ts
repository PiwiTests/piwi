import { describe, expect, test } from 'vitest';
import { PIWI_FEATURE_GROUPS } from '#shared/piwi-features';
import { DEMO_EXAMPLES, NO_DEMO_EXAMPLE, NO_DEMO_EXAMPLE_NEEDS } from '#shared/demo/demo-examples.mjs';

/**
 * Every feature of the catalog has a demo example on its docs page, or a reason it has none: one of its needs the
 * demo cannot hold, or a reason given for its page. A feature added without either fails here, so the demo keeps
 * up with the product.
 */

const features = PIWI_FEATURE_GROUPS.flatMap((group) => group.features).map((feature) => ({
  ...feature,
  page: feature.doc.split('#')[0]!,
}));
const examplePages = new Set(DEMO_EXAMPLES.map((example) => example.doc));
const excusedByNeed = (feature: (typeof features)[number]) =>
  feature.needs.some((need) => need in NO_DEMO_EXAMPLE_NEEDS);

describe('the demo examples cover the feature catalog', () => {
  test('every feature has a demo example or a reason for having none', () => {
    const uncovered = features.filter(
      (feature) => !examplePages.has(feature.page) && !excusedByNeed(feature) && !(feature.page in NO_DEMO_EXAMPLE),
    );
    expect(uncovered.map((feature) => `${feature.page} (${feature.title})`)).toEqual([]);
  });

  test('a reason names a catalog page that has no example, and says why', () => {
    const pages = new Set(features.map((feature) => feature.page));
    for (const [page, reason] of Object.entries(NO_DEMO_EXAMPLE)) {
      expect(pages.has(page), `${page} is a page of the catalog`).toBe(true);
      expect(examplePages.has(page), `${page} has an example, so it needs no reason`).toBe(false);
      expect(reason, page).toMatch(/^[A-Z].*\.$/);
    }
  });
});

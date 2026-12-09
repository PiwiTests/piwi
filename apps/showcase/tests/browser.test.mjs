import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { emptyCorner } from '../lib/browser.mjs';

/** A corner as `cornersOf` reads it: an element of the page's own, with nothing there, unless `what` says so. */
const corner = (x, y, depth, what = {}) => ({ x, y, depth, own: true, text: false, control: false, ...what });

describe('the corner the test’s pointer is parked in', () => {
  test('is the outermost empty one: the page’s main column over its header bar', () => {
    const corners = [corner(2, 2, 3), corner(797, 2, 4, { control: true }), corner(2, 447, 2), corner(797, 447, 2)];
    assert.deepEqual(emptyCorner(corners), corners[2]);
  });

  test('is never on text, on what takes a click, on Piwi’s own bar, nor outside the page', () => {
    const corners = [
      corner(2, 2, 2, { own: false }),
      corner(797, 2, 3, { text: true }),
      corner(2, 447, 4, { control: true }),
      corner(797, 447, -1),
    ];
    assert.equal(emptyCorner(corners), null);
    assert.deepEqual(emptyCorner([...corners.slice(0, 3), corner(797, 447, 5)]), corner(797, 447, 5));
  });
});

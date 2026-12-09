import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { chromium } from 'playwright';
import { cornersOf, emptyCorner } from '../lib/browser.mjs';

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

describe('the corners of a page, read in it', () => {
  let browser;
  let page;
  before(async () => {
    browser = await chromium.launch();
    page = await browser.newPage({ viewport: { width: 400, height: 300 } });
  });
  after(() => browser?.close());

  /** A box at one corner of the viewport. */
  const at = (corner) => `position:fixed;${corner};width:60px;height:60px;margin:0;`;

  test('tell text, a control and Piwi’s own bar from an empty corner', async () => {
    await page.setContent(`<body style="margin:0">
      <p style="${at('top:0;left:0')}">Total</p>
      <a href="#" style="${at('top:0;right:0')}display:block"></a>
      <div id="__piwi-pause-bar" role="toolbar" style="${at('bottom:0;left:0')}"></div>
    </body>`);
    const [text, control, piwi, empty] = await cornersOf(page);
    assert.deepEqual(text, { x: 2, y: 2, depth: 2, own: true, text: true, control: false });
    assert.deepEqual(control, { x: 397, y: 2, depth: 2, own: true, text: false, control: true });
    assert.deepEqual(piwi, { x: 2, y: 297, depth: 2, own: false, text: false, control: false });
    assert.deepEqual(empty, { x: 397, y: 297, depth: 1, own: true, text: false, control: false });
    assert.deepEqual(emptyCorner([text, control, piwi, empty]), empty);
  });

  test('take a landmark, or an element only a script focuses, for no control', async () => {
    await page.setContent(`<body style="margin:0">
      <div role="main" tabindex="-1" style="height:100vh"></div>
    </body>`);
    const corners = await cornersOf(page);
    assert.deepEqual(
      corners.map(({ depth, control }) => ({ depth, control })),
      Array(4).fill({ depth: 2, control: false }),
    );
  });
});

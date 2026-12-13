import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from '@playwright/test';
import type { ViewInput } from '@piwitests/core/run-view';
import {
  freshOverlays,
  playWithOverlays,
  pointerAfter,
  type OverlayState,
} from '../src/internal/capture/view-overlays.js';

/**
 * What a viewer's input shows that the frames never carry (`view-overlays.ts`), in real Chromium: a press on a
 * `<select>`, or Space on a focused one, opens its list in the view in place of the browser's, its release not played,
 * and `choose` picks an option with the events a person's choice fires; a `<select>` that holds a secret opens none. A
 * right click opens the context menu where no listener of the page prevents it, and its entries play; the pointer's
 * cursor and tooltip go once each time they change, never while a button is held.
 */

const PAGE = `<!doctype html><meta charset="utf-8"><style>body { margin: 0; font: 16px sans-serif }</style>
<select id="country" style="position: absolute; left: 20px; top: 20px; width: 200px; height: 30px; font-size: 14px">
  <option>France</option>
  <optgroup label="Elsewhere"><option>Spain</option><option disabled>Mars</option></optgroup>
</select>
<select id="card" autocomplete="one-time-code" style="position: absolute; left: 20px; top: 80px; width: 200px">
  <option>01</option><option>02</option>
</select>
<a href="#" title="Opens the help" style="position: absolute; left: 20px; top: 140px; cursor: pointer">Help</a>
<p style="position: absolute; left: 20px; top: 200px; margin: 0">Some text</p>
<div id="own" style="position: absolute; left: 300px; top: 20px; width: 100px; height: 100px"></div>
<script>
  window.changes = [];
  document.getElementById('country').addEventListener('change', (e) => changes.push(e.target.value));
  document.getElementById('own').addEventListener('contextmenu', (e) => e.preventDefault());
</script>`;

let browser: Browser;
let page: Page;
let state: OverlayState;

beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});
beforeEach(async () => {
  page = await browser.newPage({ viewport: { width: 600, height: 400 } });
  await page.setContent(PAGE);
  state = freshOverlays();
});

const mouse = (page: Page) => ({
  play: (event: ViewInput) =>
    playWithOverlays(page, event, state, async () => {
      if (event.type !== 'mouse') return;
      if (event.action === 'move') return page.mouse.move(event.x, event.y);
      await page.mouse.move(event.x, event.y);
      if (event.action === 'click') return page.mouse.click(event.x, event.y, { button: event.button });
      if (event.action === 'down') return page.mouse.down({ button: event.button });
      return page.mouse.up({ button: event.button });
    }),
});

describe('view overlays', { timeout: 30_000 }, () => {
  it('opens a select’s list in the view and chooses its option with the events of a person’s choice', async () => {
    const { play } = mouse(page);
    const list = await play({ type: 'mouse', action: 'down', x: 50, y: 30, button: 'left' });
    expect(list).toMatchObject({
      kind: 'list',
      x: 20,
      y: 20,
      width: 200,
      height: 30,
      fontSize: 14,
      selected: 0,
      options: [
        { label: 'France', group: '', disabled: false },
        { label: 'Spain', group: 'Elsewhere', disabled: false },
        { label: 'Mars', group: 'Elsewhere', disabled: true },
      ],
    });
    expect(await page.evaluate(() => (globalThis as any).document.activeElement?.id)).toBe('country');
    expect(await play({ type: 'mouse', action: 'up', x: 50, y: 30, button: 'left' })).toBeNull();
    expect(state.skipUp).toBe(false);
    await playWithOverlays(page, { type: 'choose', index: 2 }, state, async () => {});
    expect(await page.evaluate(() => (globalThis as any).changes as string[])).toEqual([]);
    await page.focus('#country');
    const again = await playWithOverlays(page, { type: 'key', action: 'press', key: ' ' }, state, async () => {});
    expect(again).toMatchObject({ kind: 'list', selected: 0 });
    await playWithOverlays(page, { type: 'choose', index: 1 }, state, async () => {});
    expect(await page.evaluate(() => (globalThis as any).changes as string[])).toEqual(['Spain']);
    expect(state.list).toBeNull();
  });

  it('opens no list for a select that holds a secret, and plays the press itself', async () => {
    let played = false;
    const shown = await playWithOverlays(
      page,
      { type: 'mouse', action: 'click', x: 50, y: 88, button: 'left', clickCount: 1 },
      state,
      async () => {
        played = true;
      },
    );
    expect(shown).toBeNull();
    expect(played).toBe(true);
  });

  it('opens the context menu where the page prevents none, and plays its entries', async () => {
    const { play } = mouse(page);
    const menu = await play({ type: 'mouse', action: 'click', x: 100, y: 300, button: 'right', clickCount: 1 });
    expect(menu).toEqual({ kind: 'menu', x: 100, y: 300, back: false, forward: false });
    expect(await play({ type: 'mouse', action: 'click', x: 350, y: 70, button: 'right', clickCount: 1 })).toBeNull();
    await playWithOverlays(page, { type: 'menu', action: 'select-all' }, state, async () => {});
    expect(await page.evaluate(() => String((globalThis as any).getSelection()))).toContain('Some text');
  });

  it('says the cursor and the tooltip once each time they change, never while a button is held', async () => {
    const over = (x: number, y: number): ViewInput[] => [{ type: 'mouse', action: 'move', x, y }];
    await page.mouse.move(30, 148);
    expect(await pointerAfter(page, over(30, 148), state, false)).toEqual({
      kind: 'pointer',
      cursor: 'pointer',
      title: 'Opens the help',
    });
    expect(await pointerAfter(page, over(32, 148), state, false)).toBeNull();
    expect(await pointerAfter(page, over(30, 208), state, true)).toBeNull();
    expect(await pointerAfter(page, over(30, 208), state, false)).toEqual({
      kind: 'pointer',
      cursor: 'text',
      title: '',
    });
    expect(await pointerAfter(page, over(500, 350), state, false)).toEqual({
      kind: 'pointer',
      cursor: 'default',
      title: '',
    });
    expect(await pointerAfter(page, [{ type: 'text', text: 'a' }], state, false)).toBeNull();
  });
});

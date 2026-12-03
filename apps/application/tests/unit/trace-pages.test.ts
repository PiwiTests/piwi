import { describe, expect, it } from 'vitest';
import type { TraceModel, TraceModelAction } from '../../types/api';
import { actionUrl, openPagesAt, pageChoices, pageUrlAt, shortUrl } from '../../app/utils/trace-pages';

const action = (
  id: string,
  pageId: string | undefined,
  start: number,
  end: number,
  urls?: TraceModelAction['urls'],
): TraceModelAction => ({
  id,
  pageId,
  kind: 'api',
  title: id,
  start,
  end,
  ...(urls ? { urls } : {}),
  has: { log: false, stack: false, dom: [], aria: [], screen: [] },
});

/**
 * Two contexts: the first opens a page at 100 that navigates to the shop, and a popup at 300 that closes at 500; the
 * second opens a page at 400. The runner's context holds none.
 */
const model: Pick<TraceModel, 'pages' | 'contexts' | 'actions'> = {
  contexts: [
    { origin: 'testRunner', options: {} },
    { origin: 'library', browser: 'chromium', options: {} },
    { origin: 'library', browser: 'firefox', options: {} },
  ],
  pages: [
    { id: 'page@a', firstSeen: 100, context: 1 },
    { id: 'page@b', firstSeen: 300, context: 1, openerId: 'page@a', closed: 500 },
    { id: 'page@c', firstSeen: 400, context: 2 },
  ],
  actions: [
    action('goto', 'page@a', 100, 150, { before: 'about:blank', after: 'https://shop.test/' }),
    action('click', 'page@a', 200, 250, { before: 'https://shop.test/', after: 'https://shop.test/cart' }),
    action('popup', 'page@b', 320, 340, { after: 'https://shop.test/help' }),
    action('expect', 'page@a', 350, 360),
    action('other', 'page@c', 420, 430, { after: 'https://admin.test/' }),
  ],
};

describe("a trace's pages around an action", () => {
  it('reads a page’s address as its last capture by then recorded it, else its first', () => {
    expect(pageUrlAt(model, 'page@a', 120)).toBe('about:blank');
    expect(pageUrlAt(model, 'page@a', 150)).toBe('https://shop.test/');
    expect(pageUrlAt(model, 'page@a', 1000)).toBe('https://shop.test/cart');
    expect(pageUrlAt(model, 'page@b', 300)).toBe('https://shop.test/help');
    expect(pageUrlAt(model, 'page@none', 300)).toBeNull();
  });

  it('gives an action’s address at a moment it captured, else its nearest, else its page’s then', () => {
    const [goto, click, , expectation] = model.actions;
    expect(actionUrl(model, goto!, 'before')).toBe('about:blank');
    expect(actionUrl(model, goto!, 'after')).toBe('https://shop.test/');
    expect(actionUrl(model, click!, 'action')).toBe('https://shop.test/cart');
    // An assertion that captured nothing reads its page's address when it ran.
    expect(actionUrl(model, expectation!, 'after')).toBe('https://shop.test/cart');
  });

  it('lists the pages open at a moment by context, numbered as the trace names them, the action’s page marked', () => {
    const at350 = openPagesAt(model, 350, 'page@a');
    expect(at350).toEqual([
      {
        number: 1,
        browser: 'chromium',
        pages: [
          {
            id: 'page@a',
            number: 1,
            url: 'https://shop.test/cart',
            openerNumber: null,
            current: true,
            actionId: 'expect',
          },
          {
            id: 'page@b',
            number: 2,
            url: 'https://shop.test/help',
            openerNumber: 1,
            current: false,
            actionId: 'popup',
          },
        ],
      },
    ]);
    // The popup has closed and the second context opened its page.
    const at550 = openPagesAt(model, 550, 'page@c');
    expect(at550.map((c) => [c.number, c.browser, c.pages.map((p) => p.number)])).toEqual([
      [1, 'chromium', [1]],
      [2, 'firefox', [3]],
    ]);
    expect(at550[1]!.pages[0]).toMatchObject({ current: true, actionId: 'other' });
  });

  it('keeps the action’s own page even when the trace names it only later, and offers a page’s first action', () => {
    const early = openPagesAt(model, 50, 'page@a');
    expect(early.flatMap((c) => c.pages.map((p) => [p.number, p.actionId]))).toEqual([[1, 'goto']]);
  });

  it('names an address without its scheme, cut to a length', () => {
    expect(shortUrl('https://shop.test/cart')).toBe('shop.test/cart');
    expect(shortUrl('about:blank')).toBe('about:blank');
    expect(shortUrl('https://shop.test/a/very/long/path/to/somewhere', 16)).toBe('shop.test/a/ver…');
  });
});

describe("a page's address between two captures", () => {
  it('follows the navigations the trace recorded, and a capture after one still wins', () => {
    const records = {
      actions: model.actions,
      events: [
        { kind: 'navigation' as const, at: 260, text: 'https://shop.test/checkout', pageId: 'page@a', status: 200 },
        { kind: 'navigation' as const, at: 300, text: 'https://shop.test/frame', pageId: 'page@b', status: 200 },
      ],
    };
    expect(pageUrlAt(records, 'page@a', 255)).toBe('https://shop.test/cart');
    expect(pageUrlAt(records, 'page@a', 270)).toBe('https://shop.test/checkout');
    // The assertion at 350 captured nothing: the navigation is the last address of its page.
    expect(actionUrl(records, model.actions[3]!, 'after')).toBe('https://shop.test/checkout');
    expect(pageUrlAt(records, 'page@b', 310)).toBe('https://shop.test/frame');
    expect(pageUrlAt(records, 'page@b', 345)).toBe('https://shop.test/help');
  });
});

describe('the pages a list can narrow to', () => {
  it("names each page by its number, the action's own marked, and offers none for a single page", () => {
    expect(pageChoices(model.pages, 'page@b')).toEqual([
      { label: 'All pages', value: 'all' },
      { label: 'Page 1', value: 'page@a' },
      { label: 'Page 2 (this action’s)', value: 'page@b' },
      { label: 'Page 3', value: 'page@c' },
    ]);
    expect(pageChoices(model.pages.slice(0, 1), 'page@a')).toEqual([]);
  });
});

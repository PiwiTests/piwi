/**
 * The desktop app's run windows (`app/utils/desktop-runs-window.ts`): which windows are a run's own, holding no IPC
 * grant, and the page window's ask as another window posts it to the dashboard window.
 */
import { describe, expect, test } from 'vitest';
import { isDesktopRunWindow, isPageWindowAsk } from '~/utils/desktop-runs-window';

describe('isDesktopRunWindow', () => {
  test('names a run’s output window, a page window and the Runs window', () => {
    for (const label of ['output-piwi-run-output-3_1', 'page-desktop-41-0', 'page-desktop-41-0-p2', 'runs']) {
      expect(isDesktopRunWindow(label)).toBe(true);
    }
  });

  test('leaves the dashboard window, another of the app’s windows and a page outside the shell', () => {
    for (const label of ['main', 'aux-1', 'runs-2', null]) expect(isDesktopRunWindow(label)).toBe(false);
  });
});

describe('isPageWindowAsk', () => {
  const ask = { ref: 'desktop-41', lane: 0, page: null, width: 1280, height: 761 };

  test('takes a run, a lane, a page or none and a size', () => {
    expect(isPageWindowAsk(ask)).toBe(true);
    expect(isPageWindowAsk({ ...ask, page: 'p2' })).toBe(true);
  });

  test('refuses a message missing a field or holding a field of another kind', () => {
    for (const value of [
      null,
      'desktop-41',
      { ...ask, ref: 41 },
      { ...ask, lane: -1 },
      { ...ask, lane: 0.5 },
      { ...ask, page: 2 },
      { ...ask, width: '1280' },
      { ref: 'desktop-41', lane: 0, page: null, width: 1280 },
    ]) {
      expect(isPageWindowAsk(value)).toBe(false);
    }
  });
});

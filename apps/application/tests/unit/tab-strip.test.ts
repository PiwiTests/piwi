import { describe, expect, test } from 'vitest';
import { shownTab, tabStripTarget } from '../../app/utils/tab-strip';

/**
 * The keyboard of the ARIA tab strips (the evidence card's, the trace view's details) and the tab a strip shows when
 * the one selected is not among its tabs.
 */
describe('tabStripTarget', () => {
  test('the arrows move to the next and the previous tab, wrapping; Home and End to the first and the last', () => {
    expect(tabStripTarget({ key: 'ArrowRight' }, 1, 4)).toBe(2);
    expect(tabStripTarget({ key: 'ArrowRight' }, 3, 4)).toBe(0);
    expect(tabStripTarget({ key: 'ArrowLeft' }, 1, 4)).toBe(0);
    expect(tabStripTarget({ key: 'ArrowLeft' }, 0, 4)).toBe(3);
    expect(tabStripTarget({ key: 'Home' }, 2, 4)).toBe(0);
    expect(tabStripTarget({ key: 'End' }, 0, 4)).toBe(3);
  });

  test('a selected tab the strip does not hold reads as before the first', () => {
    expect(tabStripTarget({ key: 'ArrowRight' }, -1, 4)).toBe(0);
    expect(tabStripTarget({ key: 'ArrowLeft' }, -1, 4)).toBe(3);
  });

  test('leaves other keys, modified keys and an empty strip alone', () => {
    expect(tabStripTarget({ key: 'Enter' }, 1, 4)).toBe(-1);
    expect(tabStripTarget({ key: 'ArrowLeft', altKey: true }, 1, 4)).toBe(-1);
    expect(tabStripTarget({ key: 'ArrowRight', ctrlKey: true }, 1, 4)).toBe(-1);
    expect(tabStripTarget({ key: 'Home', metaKey: true }, 1, 4)).toBe(-1);
    expect(tabStripTarget({ key: 'ArrowRight' }, -1, 0)).toBe(-1);
  });
});

describe('shownTab', () => {
  test('shows the selected tab when the strip holds it, else its first', () => {
    expect(shownTab('network', ['timeline', 'screen', 'network'])).toBe('network');
    // A citation of the State tab in a project without the capture fixtures, which the strip leaves out.
    expect(shownTab('state', ['timeline', 'screen', 'source'])).toBe('timeline');
    expect(shownTab('state', [])).toBe('state');
  });
});

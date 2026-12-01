import { describe, expect, test } from 'vitest';
import { ariaSnapshotPart, focusAriaSnapshot } from '../../server/utils/aria-snapshot-cut';
import { MENU_ERROR, pageSnapshot } from './aria-page-snapshot';

const CELL_ERROR = [
  'Error: expect(locator).toHaveText(expected) failed',
  '',
  "Locator: getByRole('cell', { name: 'Value 17' })",
  'Expected string: "Value 18"',
  'Received string: "Value 17"',
].join('\n');

describe('ariaSnapshotPart', () => {
  test('returns the whole snapshot when it fits', () => {
    const part = ariaSnapshotPart('- a\n- b', 0, 100);
    expect(part).toEqual({ text: '- a\n- b', total: 7, offset: 0, nextOffset: null });
  });

  test('cuts at a line end and names where the next part starts', () => {
    const snapshot = pageSnapshot();
    const part = ariaSnapshotPart(snapshot, 0, 1000);
    expect(part.text.length).toBeLessThanOrEqual(1000);
    expect(snapshot.startsWith(part.text)).toBe(true);
    expect(snapshot[part.text.length]).toBe('\n');
    expect(part.nextOffset).toBe(part.text.length + 1);
  });

  test('reads the whole snapshot back, part after part', () => {
    const snapshot = pageSnapshot();
    const parts: string[] = [];
    for (let offset: number | null = 0; offset != null;) {
      const part = ariaSnapshotPart(snapshot, offset, 700);
      parts.push(part.text);
      offset = part.nextOffset;
    }
    expect(parts.join('\n')).toBe(snapshot);
  });

  test('cuts a line longer than the part, and goes on from there', () => {
    const snapshot = `- paragraph: ${'x'.repeat(50)}\n- button "OK"`;
    const first = ariaSnapshotPart(snapshot, 0, 20);
    expect(first.text).toHaveLength(20);
    expect(first.nextOffset).toBe(20);
    expect(ariaSnapshotPart(snapshot, 1e9, 20)).toMatchObject({ text: '', nextOffset: null });
  });
});

describe('focusAriaSnapshot', () => {
  test('returns the snapshot unchanged when it fits', () => {
    const snapshot = pageSnapshot(2, 2);
    expect(focusAriaSnapshot(snapshot, 10_000, { error: MENU_ERROR })).toBe(snapshot);
  });

  test('keeps an open menu that comes last on the page, inside the budget', () => {
    const out = focusAriaSnapshot(pageSnapshot(), 3000, { error: MENU_ERROR });
    expect(out.length).toBeLessThanOrEqual(3000);
    expect(out).toContain('- menu "Dashboard" [ref=e350]:');
    expect(out).toContain('menuitem "Logout"');
    // The menu's ancestors stay, so its place in the tree reads right.
    expect(out.indexOf('- generic [ref=e2]:')).toBeLessThan(out.indexOf('- menu "Dashboard"'));
    expect(out).toMatch(/# … \d+ lines left out/);
  });

  test('keeps the rows around the element the failing locator names', () => {
    const out = focusAriaSnapshot(pageSnapshot(), 3000, { error: CELL_ERROR });
    expect(out.length).toBeLessThanOrEqual(3000);
    expect(out).toContain('cell "Value 17"');
    // The rows next to it come too, and the table's ancestors.
    expect(out).toContain('cell "Value 16"');
    expect(out).toContain('cell "Value 18"');
    expect(out).toContain('- main [ref=m1]:');
  });

  test('keeps the closest match when no element has the locator’s name', () => {
    const error = CELL_ERROR.replace("'Value 17'", "'Value 17 total'");
    expect(focusAriaSnapshot(pageSnapshot(), 3000, { error })).toContain('cell "Value 17"');
  });

  test('fills the rest from the top of the page', () => {
    const out = focusAriaSnapshot(pageSnapshot(), 3000, { error: MENU_ERROR });
    expect(out.startsWith('- document [ref=e1]:\n  - generic [ref=e2]:')).toBe(true);
    expect(out).toContain('link "Component page 0"');
  });

  test('gives each run of lines left out its place in the snapshot with offsets', () => {
    const snapshot = pageSnapshot();
    const out = focusAriaSnapshot(snapshot, 3000, { error: MENU_ERROR, offsets: true });
    const markers = [...out.matchAll(/# … (\d+) lines? left out \(ariaOffset (\d+)\)/g)];
    expect(markers.length).toBeGreaterThan(0);
    for (const [, , offset] of markers) {
      const at = Number(offset);
      expect(at === 0 || snapshot[at - 1] === '\n').toBe(true);
      // The lines the marker stands for are not in the cut.
      const firstLeftOut = snapshot.slice(at, snapshot.indexOf('\n', at));
      expect(out.split('\n')).not.toContain(firstLeftOut);
    }
    expect(focusAriaSnapshot(snapshot, 3000, { error: MENU_ERROR })).not.toContain('ariaOffset');
  });

  test('counts every line of the snapshot once, kept or left out', () => {
    const snapshot = pageSnapshot();
    const out = focusAriaSnapshot(snapshot, 3000, { error: CELL_ERROR });
    const lines = out.split('\n');
    const leftOut = lines
      .map((l) => /# … (\d+) lines? left out/.exec(l)?.[1])
      .filter(Boolean)
      .reduce((sum, n) => sum + Number(n), 0);
    expect(lines.filter((l) => !l.includes('left out')).length + leftOut).toBe(snapshot.split('\n').length);
  });

  test('keeps the start of the page without a failing locator', () => {
    const out = focusAriaSnapshot(pageSnapshot(), 2000, { error: null });
    expect(out.length).toBeLessThanOrEqual(2000);
    expect(out.startsWith('- document [ref=e1]:')).toBe(true);
    expect(out).toContain('menu "Dashboard"');
    expect(out).toContain('- main [ref=m1]:');
  });

  test('cuts a line longer than a page of its own', () => {
    const snapshot = `- main:\n  - paragraph: ${'word '.repeat(2000)}\n  - button "OK"`;
    const out = focusAriaSnapshot(snapshot, 3000);
    expect(out.length).toBeLessThanOrEqual(3000);
    expect(out).toContain('- button "OK"');
  });
});

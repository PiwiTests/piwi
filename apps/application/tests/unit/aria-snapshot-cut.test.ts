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

/** The error of a locator that names `name` by role, or by text without one. */
function errorFor(locator: string): string {
  return `Error: expect(locator).toBeVisible() failed\n\nLocator: ${locator}\nExpected: visible`;
}

/** A side navigation of `count` links, as long as a real one. */
function navigation(count: number): string[] {
  const lines = ['- navigation "Main" [ref=n]:', '  - list [ref=nl]:'];
  for (let i = 0; i < count; i++)
    lines.push(`    - listitem [ref=ni${i}]:`, `      - link "Component page ${i}" [ref=nk${i}]`);
  return lines;
}

/** Puts back, in place of each `# … N lines left out (ariaOffset X)` line, the N lines of `snapshot` from X. */
function restored(cut: string, snapshot: string): string {
  return cut
    .split('\n')
    .map((line) => {
      const marker = /^\s*# … (\d+) lines? left out \(ariaOffset (\d+)\)$/.exec(line);
      if (!marker) return line;
      return snapshot.slice(Number(marker[2])).split('\n').slice(0, Number(marker[1])).join('\n');
    })
    .join('\n');
}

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

  test('moves on with a part of no characters', () => {
    expect(ariaSnapshotPart('- a\n- b', 0, 0)).toMatchObject({ text: '-', nextOffset: 1 });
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

  test('gives each run of lines left out the place of its first line, so the lines can be put back', () => {
    const snapshot = pageSnapshot();
    for (const error of [MENU_ERROR, CELL_ERROR, null]) {
      const out = focusAriaSnapshot(snapshot, 3000, { error, offsets: true });
      expect(out).toMatch(/\(ariaOffset \d+\)/);
      expect(restored(out, snapshot)).toBe(snapshot);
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

  test('keeps the target line when its ancestors take more than its share', () => {
    const snapshot = [
      ...navigation(200),
      `- complementary "${'Filters panel '.repeat(10)}" [ref=c]:`,
      `  - region "${'Saved filters '.repeat(10)}" [ref=r]:`,
      '    - list [ref=l]:',
      ...Array.from({ length: 41 }, (_, i) => `      - listitem "Saved filter ${i}" [ref=s${i}]`),
    ].join('\n');
    const error = errorFor("getByRole('listitem', { name: 'Saved filter 35' })");
    const out = focusAriaSnapshot(snapshot, 4000, { error, offsets: true });
    expect(out).toContain('listitem "Saved filter 35"');
    expect(out).toContain('listitem "Saved filter 36"');
    expect(restored(out, snapshot)).toBe(snapshot);
  });

  test('keeps a target nested deep in wrappers, and each of several', () => {
    const nest = (depth: number, leaf: string, tag: string) =>
      Array.from({ length: depth }, (_, d) => `${'  '.repeat(d)}- generic [ref=${tag}${d}]:`).concat(
        `${'  '.repeat(depth)}- ${leaf}`,
      );
    const one = [...navigation(150), ...nest(38, 'button "Save draft" [ref=b]', 'g')].join('\n');
    expect(focusAriaSnapshot(one, 4000, { error: errorFor("getByRole('button', { name: 'Save draft' })") })).toContain(
      'button "Save draft"',
    );
    const three = [
      ...navigation(150),
      ...nest(16, 'button "Delete" [ref=d1]', 'a'),
      ...nest(16, 'button "Delete" [ref=d2]', 'b'),
      ...nest(16, 'button "Delete" [ref=d3]', 'c'),
    ].join('\n');
    const out = focusAriaSnapshot(three, 4000, { error: errorFor("getByRole('button', { name: 'Delete' })") });
    expect(out.match(/button "Delete"/g)).toHaveLength(3);
  });

  test('reads a node Playwright quotes because its name holds a colon', () => {
    const snapshot = pageSnapshot()
      .replace('- menu "Dashboard" [ref=e350]:', `- 'dialog "Filter: Status" [ref=e350]':`)
      .replace('- cell "Value 17" [ref=v17]', `- 'cell "Value: 17" [ref=v17]'`);
    expect(focusAriaSnapshot(snapshot, 3000)).toContain(`'dialog "Filter: Status" [ref=e350]':`);
    const error = errorFor("getByRole('cell', { name: 'Value: 17' })");
    expect(focusAriaSnapshot(snapshot, 3000, { error })).toContain(`'cell "Value: 17" [ref=v17]'`);
  });

  test('reads CRLF line ends', () => {
    expect(focusAriaSnapshot(pageSnapshot().replace(/\n/g, '\r\n'), 3000)).toContain('- menu "Dashboard"');
  });

  test('reads a line full of brackets in linear time', () => {
    const snapshot = `- main:\n  - text: ${'['.repeat(99_000)}\n  - button "OK"`;
    const started = performance.now();
    expect(focusAriaSnapshot(snapshot, 3000)).toContain('- button "OK"');
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test('reads a regex name with no special characters as its text, and no other', () => {
    const plain = focusAriaSnapshot(pageSnapshot(), 3000, {
      error: errorFor("getByRole('cell', { name: /Value 25/ })"),
    });
    expect(plain).toContain('cell "Value 25"');
    const pattern = errorFor("getByRole('cell', { name: /Value \\d+5/ })");
    expect(focusAriaSnapshot(pageSnapshot(), 3000, { error: pattern })).toBe(focusAriaSnapshot(pageSnapshot(), 3000));
  });

  test('keeps the first names that hold the locator’s', () => {
    const error = errorFor("getByRole('link', { name: 'page 17' })");
    const out = focusAriaSnapshot(pageSnapshot(200), 3000, { error });
    expect(out).toContain('link "Component page 17"');
    expect(out).toContain('link "Component page 171"');
  });

  test('picks no closest match from words the names do not share', () => {
    const snapshot = [...navigation(150), '- link "Контакты" [ref=x]', '- link "Your profile" [ref=y]'].join('\n');
    const none = focusAriaSnapshot(snapshot, 2000);
    for (const locator of ["getByText('Профиль')", "getByRole('link', { name: 'Your orders' })", "getByText('+')"]) {
      expect(focusAriaSnapshot(snapshot, 2000, { error: errorFor(locator) })).toBe(none);
    }
  });

  test('drops lines until the left-out lines fit too', () => {
    const snapshot = [
      ...navigation(120).map((line) => `${' '.repeat(30)}${line}`),
      ...pageSnapshot(0, 60).split('\n'),
    ].join('\n');
    const error = errorFor("getByRole('cell', { name: 'Value 40' })");
    const out = focusAriaSnapshot(snapshot, 1000, { error, offsets: true });
    expect(out.length).toBeLessThanOrEqual(1000);
    expect(out).toContain('cell "Value 40"');
    expect(restored(out, snapshot)).toBe(snapshot);
  });

  test('says where to read a shortened line whole', () => {
    const long = `  - paragraph: ${'word '.repeat(200)}`;
    const snapshot = `- main:\n${long}\n${'  - button "OK"\n'.repeat(400)}`;
    const out = focusAriaSnapshot(snapshot, 3000, { offsets: true });
    expect(out).toContain(` … (ariaOffset ${snapshot.indexOf(long)})`);
  });

  test('returns nothing when not even the left-out lines fit', () => {
    expect(focusAriaSnapshot(pageSnapshot(), 10)).toBe('');
  });
});

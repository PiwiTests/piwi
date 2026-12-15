import { describe, expect, test } from 'vitest';
import type { DesktopListedTest } from '#shared/desktop-tests';
import { compileTestSearch, parseTestSearch } from '#shared/test-search';
import {
  DESKTOP_TESTS_SEARCH_FIELDS,
  desktopLastResults,
  desktopTestResult,
  desktopTestRows,
  desktopTestsTree,
  isWatchedNode,
} from '../../app/utils/desktop-tests-tree';

/** The Runs window's Tests panel: a linked folder's tests as a tree, searched and shown by their last result here. */

const ADDS: DesktopListedTest = {
  file: 'tests/cart.spec.ts',
  line: 3,
  column: 1,
  title: 'adds',
  suites: [],
  projects: ['chromium', 'firefox'],
  tags: ['@smoke'],
};
const PAYS: DesktopListedTest = {
  file: 'tests/cart.spec.ts',
  line: 8,
  column: 3,
  title: 'pays',
  suites: [{ title: 'checkout', line: 7 }],
  projects: ['chromium', 'firefox'],
  tags: [],
};
const SIGNS: DesktopListedTest = {
  file: 'tests/a-login.spec.ts',
  line: 2,
  column: 1,
  title: 'signs in',
  suites: [],
  projects: [''],
  tags: [],
};

const search = (query: string) => compileTestSearch(parseTestSearch(query, DESKTOP_TESTS_SEARCH_FIELDS));

/** One run of the hub, its attempts ending in order. */
function runOf(...attempts: Array<{ title: string; project: string; ok: boolean; status?: string; file?: string }>) {
  return {
    started: 1000,
    attempts: attempts.map((a, n) => ({
      n,
      lane: 0,
      test: `id-${n}`,
      retry: 0,
      title: a.title,
      project: a.project,
      began: n * 10,
      ended: n * 10 + 5,
      status: a.status ?? (a.ok ? 'passed' : 'failed'),
      ok: a.ok,
      pausedMs: 0,
      ...(a.file ? { file: a.file } : {}),
    })),
  };
}

describe('the tests tree', () => {
  test('nests specs, describe blocks, tests and their projects, each node naming what a run of it takes', () => {
    const tree = desktopTestsTree([ADDS, PAYS, SIGNS]);
    expect(tree.map((n) => [n.label, n.tests])).toEqual([
      ['tests/a-login.spec.ts', 1],
      ['tests/cart.spec.ts', 2],
    ]);
    const cart = tree[1]!;
    expect(cart.case).toEqual({ file: 'tests/cart.spec.ts', line: null, titles: null, project: null });
    const [adds, checkout] = cart.children;
    expect(adds!.children.map((p) => p.case)).toEqual([
      { file: 'tests/cart.spec.ts', line: 3, titles: ['adds'], project: 'chromium' },
      { file: 'tests/cart.spec.ts', line: 3, titles: ['adds'], project: 'firefox' },
    ]);
    expect(adds!.case.project).toBeNull();
    expect(checkout!.case).toEqual({ file: 'tests/cart.spec.ts', line: 7, titles: null, project: null });
    expect(checkout!.children[0]!.case.titles).toEqual(['checkout', 'pays']);
    expect(tree[0]!.children[0]!.children).toEqual([]);
  });

  test('keeps what the search takes, a project qualifier running the test in that project alone', () => {
    expect(desktopTestsTree([ADDS, PAYS, SIGNS], { matches: search('tag:smoke') }).map((n) => n.label)).toEqual([
      'tests/cart.spec.ts',
    ]);
    const firefox = desktopTestsTree([ADDS], { matches: search('project:firefox') });
    expect(firefox[0]!.children[0]!.case.project).toBe('firefox');
    expect(desktopTestsTree([ADDS, PAYS, SIGNS], { matches: search('checkout') })[0]!.children[0]!.label).toBe(
      'checkout',
    );
  });

  test('shows each test by its last result in the runs the hub holds, the worst one up the tree', () => {
    const results = desktopLastResults({
      'desktop-1': runOf(
        { title: 'tests/cart.spec.ts › checkout › pays', project: 'chromium', ok: false },
        { title: 'cart.spec.ts › adds', project: 'chromium', ok: true },
        { title: 'cart.spec.ts › checkout › pays', project: 'firefox', ok: true },
      ),
    });
    const tree = desktopTestsTree([ADDS, PAYS, SIGNS], { results });
    const cart = tree[1]!;
    expect(cart.result).toBe('failed');
    expect(cart.children[0]!.children.map((p) => p.result)).toEqual(['passed', null]);
    expect(desktopTestsTree([ADDS, PAYS, SIGNS], { results, shown: 'failed' })[0]!.children[0]!.label).toBe('checkout');
    expect(desktopTestsTree([ADDS, PAYS, SIGNS], { results, shown: 'notRun' }).map((n) => n.tests)).toEqual([1, 1]);
  });

  test('tells two tests of one title apart by the spec their attempt names', () => {
    const other: DesktopListedTest = { ...ADDS, file: 'tests/other.spec.ts' };
    const results = desktopLastResults({
      'desktop-2': runOf({ title: 'adds', project: 'chromium', ok: false, file: 'e2e/tests/other.spec.ts' }),
    });
    expect(desktopTestResult(results, other, 'chromium')).toBe('failed');
    expect(desktopTestResult(results, ADDS, 'chromium')).toBeNull();
  });

  test('lists the rows under open nodes, every row while filtering, and tells a watched node', () => {
    const tree = desktopTestsTree([ADDS, PAYS]);
    expect(desktopTestRows(tree, new Set()).map((r) => r.node.label)).toEqual(['tests/cart.spec.ts']);
    expect(desktopTestRows(tree, new Set([tree[0]!.key])).map((r) => [r.node.label, r.depth])).toEqual([
      ['tests/cart.spec.ts', 0],
      ['adds', 1],
      ['checkout', 1],
    ]);
    expect(desktopTestRows(tree, new Set(), true)).toHaveLength(8);
    const watched = new Set([JSON.stringify(['tests/cart.spec.ts', null, null, null])]);
    expect(isWatchedNode(tree[0]!, watched)).toBe(true);
    expect(isWatchedNode(tree[0]!.children[0]!, watched)).toBe(false);
  });
});

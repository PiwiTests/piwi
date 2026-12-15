import { describe, expect, test } from 'vitest';
import { desktopRunCaseKey, type DesktopListedTest, type DesktopRunCase } from '#shared/desktop-tests';
import { compileTestSearch, parseTestSearch } from '#shared/test-search';
import {
  DESKTOP_TESTS_SEARCH_FIELDS,
  desktopLastResults,
  desktopTeamResults,
  desktopTestResult,
  desktopTestRows,
  desktopTestsTree,
  isWatchedNode,
  toggledWatch,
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
    expect(cart.cases).toEqual([{ file: 'tests/cart.spec.ts', line: null, titles: null, project: null }]);
    const [adds, checkout] = cart.children;
    expect(adds!.children.flatMap((p) => p.cases)).toEqual([
      { file: 'tests/cart.spec.ts', line: 3, titles: ['adds'], project: 'chromium' },
      { file: 'tests/cart.spec.ts', line: 3, titles: ['adds'], project: 'firefox' },
    ]);
    expect(adds!.cases.map((c) => c.project)).toEqual([null]);
    expect(checkout!.cases).toEqual([{ file: 'tests/cart.spec.ts', line: 7, titles: null, project: null }]);
    expect(checkout!.children[0]!.cases[0]!.titles).toEqual(['checkout', 'pays']);
    expect(tree[0]!.cases).toEqual([{ file: 'tests/a-login.spec.ts', line: null, titles: null, project: null }]);
    expect(tree[0]!.children[0]!.children).toEqual([]);
  });

  test('keeps what the search takes, a project qualifier running each node in that project alone', () => {
    expect(desktopTestsTree([ADDS, PAYS, SIGNS], { matches: search('tag:smoke') }).map((n) => n.label)).toEqual([
      'tests/cart.spec.ts',
    ]);
    const firefox = desktopTestsTree([ADDS, PAYS], { matches: search('project:firefox') });
    expect(firefox[0]!.cases).toEqual([{ file: 'tests/cart.spec.ts', line: null, titles: null, project: 'firefox' }]);
    expect(firefox[0]!.children[0]!.cases.map((c) => c.project)).toEqual(['firefox']);
    expect(firefox[0]!.children[1]!.cases).toEqual([
      { file: 'tests/cart.spec.ts', line: 7, titles: null, project: 'firefox' },
    ]);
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

  test('runs a node in each project shown when the filters keep some of its projects, and in all when they keep all', () => {
    const three: DesktopListedTest = { ...ADDS, projects: ['chromium', 'firefox', 'webkit'] };
    const two = desktopTestsTree([three], { matches: search('-browser:webkit') });
    expect(two[0]!.cases.map((c) => c.project)).toEqual(['chromium', 'firefox']);
    expect(two[0]!.children[0]!.cases.map((c) => c.project)).toEqual(['chromium', 'firefox']);
    const results = desktopLastResults({
      'desktop-1': runOf(
        { title: 'cart.spec.ts › adds', project: 'chromium', ok: false },
        { title: 'cart.spec.ts › checkout › pays', project: 'firefox', ok: false },
      ),
    });
    const failed = desktopTestsTree([ADDS, PAYS], { results, shown: 'failed' });
    expect(failed[0]!.cases.map((c) => c.project)).toEqual([null]);
    expect(failed[0]!.children.map((n) => n.cases.map((c) => c.project))).toEqual([['chromium'], ['firefox']]);
  });

  test('runs a node in the projects shown when the filters hide every test of another of its projects', () => {
    const smoke: DesktopListedTest = { ...ADDS, projects: ['chromium'] };
    const mobile: DesktopListedTest = { ...PAYS, suites: [], projects: ['mobile'] };
    const tree = desktopTestsTree([smoke, mobile], { matches: search('tag:smoke') });
    expect(tree[0]!.cases.map((c) => c.project)).toEqual(['chromium']);
    expect(desktopTestsTree([smoke, mobile])[0]!.cases.map((c) => c.project)).toEqual([null]);
  });

  test('tells a node watched in every project or in the projects shown, and turns its watch over without twins', () => {
    const all = desktopTestsTree([ADDS, PAYS])[0]!;
    const chromium = desktopTestsTree([ADDS, PAYS], { matches: search('browser:chromium') })[0]!;
    const keys = (cases: readonly DesktopRunCase[]) => new Set(cases.map(desktopRunCaseKey));
    const watchedAll = toggledWatch(all, []);
    expect(watchedAll).toMatchObject({ on: true, cases: all.cases });
    expect(isWatchedNode(chromium, keys(watchedAll.cases))).toBe(true);
    expect(toggledWatch(chromium, watchedAll.cases)).toEqual({ on: false, cases: [] });
    const watchedChromium = toggledWatch(chromium, []).cases;
    expect(isWatchedNode(all, keys(watchedChromium))).toBe(false);
    expect(toggledWatch(all, watchedChromium)).toEqual({ on: true, cases: all.cases });
    const firefox = desktopTestsTree([ADDS, PAYS], { matches: search('browser:firefox') })[0]!;
    expect(toggledWatch(firefox, watchedChromium).cases.map((c) => c.project)).toEqual(['chromium', 'firefox']);
  });

  test('marks each test by what the team instance says of it, the worst up the tree, and filters by it', () => {
    const tests = [
      { filePath: 'e2e/tests/cart.spec.ts', titles: ['checkout', 'pays'], status: 'flaky' as const },
      { filePath: 'e2e/tests/cart.spec.ts', titles: ['adds'], status: 'failed' as const },
      { filePath: 'e2e/tests/a-login.spec.ts', titles: ['signs out'], status: 'failed' as const },
    ];
    const team = desktopTeamResults({ tests, files: tests.map((t) => t.filePath) });
    const tree = desktopTestsTree([ADDS, PAYS, SIGNS], { team });
    expect(tree.map((n) => [n.label, n.team])).toEqual([
      ['tests/a-login.spec.ts', null],
      ['tests/cart.spec.ts', 'failed'],
    ]);
    expect(tree[1]!.children.map((n) => n.team)).toEqual(['failed', 'flaky']);
    expect(tree[1]!.children[0]!.children.map((n) => n.team)).toEqual(['failed', 'failed']);
    const flaky = desktopTestsTree([ADDS, PAYS, SIGNS], { team, shown: 'teamFlaky' });
    expect(flaky.map((n) => n.label)).toEqual(['tests/cart.spec.ts']);
    expect(flaky[0]!.children.map((n) => n.label)).toEqual(['checkout']);
    expect(desktopTestsTree([ADDS, PAYS, SIGNS], { team, shown: 'teamFailed' })[0]!.tests).toBe(1);
    expect(desktopTestsTree([ADDS, PAYS, SIGNS]).every((n) => n.team === null)).toBe(true);
    const twice = desktopTeamResults({ tests, files: ['e2e/tests/cart.spec.ts', 'old/tests/cart.spec.ts'] });
    expect(desktopTestsTree([ADDS, PAYS], { team: twice })[0]!.team).toBeNull();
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
    const both = desktopTestsTree([{ ...ADDS, projects: ['chromium', 'firefox', 'webkit'] }], {
      matches: search('-browser:webkit'),
    })[0]!;
    const chromium = JSON.stringify(['tests/cart.spec.ts', null, null, 'chromium']);
    const firefox = JSON.stringify(['tests/cart.spec.ts', null, null, 'firefox']);
    expect(isWatchedNode(both, new Set([chromium]))).toBe(false);
    expect(isWatchedNode(both, new Set([chromium, firefox]))).toBe(true);
  });
});

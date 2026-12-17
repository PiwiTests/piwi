import { describe, expect, test } from 'vitest';
import { desktopRunCaseKey, type DesktopListedTest, type DesktopRunCase } from '#shared/desktop-tests';
import { compileTestSearch, parseTestSearch } from '#shared/test-search';
import {
  DESKTOP_TESTS_SEARCH_FIELDS,
  desktopContainerKeys,
  desktopLastResults,
  desktopRunAllCases,
  desktopRunningTests,
  desktopShownCounts,
  desktopTeamResults,
  desktopTestCounts,
  desktopTestResult,
  desktopTestRows,
  desktopTestsByFolder,
  desktopTestsTree,
  isWatchedNode,
  toggledWatch,
  type DesktopRunFolders,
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

/** The linked folder `/code/shop/e2e`, the runs of the tests below in it, but `desktop-2`, which ran in the folder above. */
const HERE: DesktopRunFolders = {
  folder: '/code/shop/e2e',
  roots: { 'desktop-0': '/code/shop/e2e', 'desktop-1': '/code/shop/e2e', 'desktop-2': '/code/shop' },
};

const search = (query: string) => compileTestSearch(parseTestSearch(query, DESKTOP_TESTS_SEARCH_FIELDS));

/** One run of the hub, its attempts ending in order, each 5 ms long but its pauses; `running` ones not ended. */
function runOf(
  ...attempts: Array<{
    title: string;
    project: string;
    ok: boolean;
    status?: string;
    file?: string;
    pausedMs?: number;
    running?: boolean;
  }>
) {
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
      ended: a.running ? null : n * 10 + 5 + (a.pausedMs ?? 0),
      status: a.running ? null : (a.status ?? (a.ok ? 'passed' : 'failed')),
      ok: a.running ? null : a.ok,
      pausedMs: a.pausedMs ?? 0,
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
    const results = desktopLastResults(
      {
        'desktop-1': runOf(
          { title: 'tests/cart.spec.ts › checkout › pays', project: 'chromium', ok: false },
          { title: 'cart.spec.ts › adds', project: 'chromium', ok: true },
          { title: 'cart.spec.ts › checkout › pays', project: 'firefox', ok: true },
        ),
      },
      HERE,
    );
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
    const results = desktopLastResults(
      {
        'desktop-1': runOf(
          { title: 'cart.spec.ts › adds', project: 'chromium', ok: false },
          { title: 'cart.spec.ts › checkout › pays', project: 'firefox', ok: false },
        ),
      },
      HERE,
    );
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
    const results = desktopLastResults(
      {
        'desktop-2': runOf({ title: 'adds', project: 'chromium', ok: false, file: 'e2e/tests/other.spec.ts' }),
      },
      HERE,
    );
    expect(desktopTestResult(results, other, 'chromium')).toBe('failed');
    expect(desktopTestResult(results, ADDS, 'chromium')).toBeNull();
  });

  test('counts only the runs of the linked folder, of a folder in it and of a folder holding it', () => {
    const adds = (file?: string, running = false) =>
      runOf({ title: 'adds', project: 'chromium', ok: false, running, ...(file ? { file } : {}) });
    const resultOf = (
      root: string | null,
      run: ReturnType<typeof runOf>,
      test = ADDS,
      folder = '/code/shop/apps/web',
    ) => desktopTestResult(desktopLastResults({ r: run }, { folder, roots: { r: root } }), test, 'chromium');
    expect(resultOf('/code/shop/apps/web', adds('tests/cart.spec.ts'))).toBe('failed');
    expect(resultOf('/code/shop/apps/admin', adds('tests/cart.spec.ts'))).toBeNull();
    expect(resultOf('/code/shop/apps/web-old', adds('tests/cart.spec.ts'))).toBeNull();
    expect(resultOf('/code/shop', adds('apps/web/tests/cart.spec.ts'))).toBe('failed');
    expect(resultOf('/code/shop', adds('apps/admin/tests/cart.spec.ts'))).toBeNull();
    expect(resultOf('/code/shop/apps/web/e2e', adds('cart.spec.ts'), { ...ADDS, file: 'e2e/cart.spec.ts' })).toBe(
      'failed',
    );
    expect(resultOf('/code/shop/apps/web/e2e', adds('tests/cart.spec.ts'))).toBeNull();
    expect(resultOf('c:/code/shop/apps/web/', adds('tests/cart.spec.ts'), ADDS, 'C:\\code\\shop\\apps\\web')).toBe(
      'failed',
    );
    expect(resultOf('/code/shop/apps/web', adds())).toBe('failed');
    expect(resultOf('/code/shop/apps/admin', adds())).toBeNull();
    expect(resultOf(null, adds('tests/cart.spec.ts'))).toBeNull();
    expect(resultOf(null, adds())).toBeNull();
    expect(resultOf('/code/shop/apps/web', adds('tests/cart.spec.ts'), ADDS, '')).toBeNull();
    expect(
      desktopTestResult(
        desktopLastResults({ r: adds() }, { folder: '/code/shop/apps/web', roots: {} }),
        ADDS,
        'chromium',
      ),
    ).toBeNull();
    const folders = {
      folder: '/code/shop/apps/web',
      roots: {
        web: '/code/shop/apps/web',
        admin: '/code/shop/apps/admin',
        shop: '/code/shop',
        e2e: '/code/shop/apps/web/e2e',
      },
    };
    const live = () => true;
    const runningOf = (ref: string, file: string) => [
      ...desktopRunningTests({ [ref]: adds(file, true) }, live, folders),
    ];
    expect(runningOf('admin', 'tests/cart.spec.ts')).toEqual([]);
    expect(runningOf('web', 'tests/cart.spec.ts')).toEqual([`chromium\x1ftests/cart.spec.ts\x1fadds`]);
    expect(runningOf('shop', 'apps/web/tests/cart.spec.ts')).toEqual([`chromium\x1ftests/cart.spec.ts\x1fadds`]);
    expect(runningOf('e2e', 'cart.spec.ts')).toEqual([`chromium\x1fe2e/cart.spec.ts\x1fadds`]);
  });

  test('lists the rows under open nodes, each with its parent and its place among its siblings, and tells a watched node', () => {
    const tree = desktopTestsTree([ADDS, PAYS]);
    const open = (keys: string[]) => (node: { key: string }) => keys.includes(node.key);
    expect(desktopTestRows(tree, open([])).map((r) => r.node.label)).toEqual(['tests/cart.spec.ts']);
    expect(
      desktopTestRows(tree, open([tree[0]!.key])).map((r) => [r.node.label, r.depth, r.parent, r.position, r.size]),
    ).toEqual([
      ['tests/cart.spec.ts', 0, -1, 1, 1],
      ['adds', 1, 0, 1, 2],
      ['checkout', 1, 0, 2, 2],
    ]);
    expect(desktopTestRows(tree, () => true)).toHaveLength(8);
    expect(desktopTestRows(tree, () => true).filter((r) => r.open)).toHaveLength(4);
    expect(desktopContainerKeys(tree)).toHaveLength(4);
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

  test('puts specs under their folders, a folder holding one folder alone taking it in, folders first', () => {
    const deep: DesktopListedTest = { ...SIGNS, file: 'e2e/tests/auth/login.spec.ts' };
    const top: DesktopListedTest = { ...SIGNS, file: 'smoke.spec.ts' };
    const near: DesktopListedTest = { ...ADDS, file: 'e2e/tests/cart.spec.ts' };
    const tree = desktopTestsByFolder(desktopTestsTree([deep, top, near]));
    expect(tree.map((n) => [n.kind, n.label, n.tests])).toEqual([
      ['folder', 'e2e/tests', 2],
      ['file', 'smoke.spec.ts', 1],
    ]);
    const [auth, cart] = tree[0]!.children;
    expect([auth!.kind, auth!.label, auth!.key]).toEqual(['folder', 'auth', 'folder\x1fe2e/tests/auth']);
    expect([cart!.label, cart!.file]).toEqual(['cart.spec.ts', 'e2e/tests/cart.spec.ts']);
    expect(auth!.children.map((n) => n.label)).toEqual(['login.spec.ts']);
    expect(tree[0]!.cases.map((c) => c.file)).toEqual(['e2e/tests/auth/login.spec.ts', 'e2e/tests/cart.spec.ts']);
    expect(tree[0]!.file).toBeNull();
  });

  test('marks the tests running now in a live run, with the last duration and the failures counted up the tree', () => {
    const runs = {
      'desktop-1': runOf(
        { title: 'cart.spec.ts › adds', project: 'chromium', ok: false, pausedMs: 40 },
        { title: 'cart.spec.ts › adds', project: 'firefox', ok: true },
        { title: 'cart.spec.ts › checkout › pays', project: 'chromium', ok: true, running: true },
      ),
      'desktop-0': runOf({ title: 'signs in', project: '', ok: true, running: true }),
    };
    const running = desktopRunningTests(runs, (ref) => ref === 'desktop-1', HERE);
    const tree = desktopTestsByFolder(
      desktopTestsTree([ADDS, PAYS, SIGNS], { results: desktopLastResults(runs, HERE), running }),
    );
    const folder = tree[0]!;
    expect([folder.label, folder.running, folder.failed]).toEqual(['tests', 1, 1]);
    const [login, cart] = folder.children;
    expect(login!.running).toBe(0);
    const [adds, checkout] = cart!.children;
    expect([adds!.ms, adds!.failed, adds!.tags]).toEqual([5, 1, ['@smoke']]);
    expect(adds!.children.map((p) => [p.result, p.ms, p.failed])).toEqual([
      ['failed', 5, 1],
      ['passed', 5, 0],
    ]);
    expect(checkout!.running).toBe(1);
    expect(checkout!.children[0]!.children.map((p) => p.running)).toEqual([1, 0]);
  });

  test('runs every node with Run all, or each node the filters show whole, else each test they show, once each', () => {
    const tree = desktopTestsByFolder(desktopTestsTree([ADDS, PAYS, SIGNS]));
    const whole = desktopTestCounts(tree);
    expect(desktopRunAllCases(tree, null)).toEqual([
      { file: 'tests/a-login.spec.ts', line: null, titles: null, project: null },
      { file: 'tests/cart.spec.ts', line: null, titles: null, project: null },
    ]);
    const firefox = desktopTestsByFolder(desktopTestsTree([ADDS, PAYS, SIGNS], { matches: search('browser:firefox') }));
    expect(desktopRunAllCases(firefox, whole)).toEqual([
      { file: 'tests/cart.spec.ts', line: null, titles: null, project: 'firefox' },
    ]);
    const adds = desktopTestsByFolder(desktopTestsTree([ADDS, PAYS, SIGNS], { matches: search('title:adds') }));
    expect(desktopRunAllCases(adds, whole)).toEqual([
      { file: 'tests/cart.spec.ts', line: 3, titles: ['adds'], project: null },
    ]);
  });

  test('counts the tests each result filter would show, a test once in each filter one of its projects passes', () => {
    const results = desktopLastResults(
      {
        'desktop-1': runOf(
          { title: 'cart.spec.ts › adds', project: 'chromium', ok: false },
          { title: 'cart.spec.ts › adds', project: 'firefox', ok: true },
        ),
      },
      HERE,
    );
    const team = desktopTeamResults({
      tests: [{ filePath: 'tests/a-login.spec.ts', titles: ['signs in'], status: 'flaky' }],
      files: ['tests/a-login.spec.ts'],
    });
    expect(desktopShownCounts([ADDS, PAYS, SIGNS], { results, team })).toEqual({
      all: 3,
      failed: 1,
      passed: 1,
      notRun: 2,
      teamFailed: 0,
      teamFlaky: 1,
    });
    expect(desktopShownCounts([ADDS, PAYS, SIGNS], { results, matches: search('browser:firefox') })).toMatchObject({
      all: 2,
      failed: 0,
      passed: 1,
    });
  });
});

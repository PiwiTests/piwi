import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { desktopAgentRunOf } from '#shared/desktop-agent-runs';
import { desktopTestsBodyOf, desktopTestsRunTitle, type DesktopRunCase } from '#shared/desktop-tests';
import { buildLocalRunPlan } from '../../app/utils/local-run-args';
import { desktopAgentRunInput } from '../../app/utils/desktop-agent-run';
import {
  DesktopTests,
  WATCH_RUN_STALE_MS,
  casesReached,
  isSuiteChange,
  watchOrder,
  watchTree,
  type FolderWatcher,
  type ReachedTest,
  type TestHistory,
} from '../../server/utils/desktop-tests';

/**
 * The Runs window's Tests panel on the desktop app's server: a linked folder's tests, a run of some of them through the
 * main window, and watch mode, which runs the watched tests again once a file their spec imports changes, or a file of
 * the application their coverage reached.
 */

let dir = '';

beforeAll(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-desktop-tests-')));
  fs.mkdirSync(path.join(dir, 'tests'));
  fs.writeFileSync(path.join(dir, 'tests', 'cart.spec.ts'), "import { money } from './money';");
  fs.writeFileSync(path.join(dir, 'tests', 'money.ts'), 'export const money = 1;');
  fs.writeFileSync(path.join(dir, 'tests', 'login.spec.ts'), "import { test } from '@playwright/test';");
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const CART: DesktopRunCase = { file: 'tests/cart.spec.ts', line: 3, titles: ['adds'], project: 'chromium' };
const LOGIN: DesktopRunCase = { file: 'tests/login.spec.ts', line: null, titles: null, project: null };

/** A tests module over the temporary folder, with a window that answers each run and a watcher the test drives. */
function harness(
  reach: Record<string, ReachedTest[]> = {},
  { answerLater = false, history = [] as TestHistory[], refusedStops = 0 } = {},
) {
  let refuse = refusedStops;
  const asked: string[] = [];
  const stopped: string[] = [];
  const started: Array<{ title: string; cases: DesktopRunCase[]; hold: boolean; repeatEach?: number }> = [];
  const answers: Array<() => void> = [];
  const watcher = Object.assign(new EventEmitter(), { close: () => (closed.count += 1) }) as unknown as FolderWatcher &
    EventEmitter;
  const closed = { count: 0, watched: 0 };
  let change: (file: string | null) => void = () => {};
  let listed = 0;
  const tests = new DesktopTests({
    folders: () => [{ id: 3, path: dir }],
    list: async () => {
      listed += 1;
      return { tests: [], errors: [`listing ${listed}`] };
    },
    start: async (start) => {
      started.push({
        title: start.title,
        cases: start.cases ?? [],
        hold: start.hold,
        ...(start.repeatEach ? { repeatEach: start.repeatEach } : {}),
      });
      const ref = `desktop-${started.length}`;
      if (answerLater) await new Promise<void>((resolve) => answers.push(resolve));
      return { ref };
    },
    watch: (_folder, listener) => {
      change = listener;
      closed.watched += 1;
      return watcher;
    },
    reach: async (_projectId, file) => {
      asked.push(file);
      return reach[file] ?? [];
    },
    history: async (_projectId, files) => history.filter((t) => files.includes(t.file)),
    stop: async (ref) => {
      stopped.push(ref);
      if (refuse > 0) {
        refuse -= 1;
        return { ok: false, message: 'The run has ended.' };
      }
      return { ok: true, message: 'Stopping.' };
    },
    settleMs: 10,
    stopRetryMs: 5,
  });
  const settled = () => new Promise((resolve) => setTimeout(resolve, 40));
  return {
    tests,
    started,
    stopped,
    asked,
    closed,
    change: (file: string | null) => change(file),
    answer: () => answers.shift()?.(),
    watcher,
    settled,
    listedCount: () => listed,
  };
}

describe('the tests of a linked folder', () => {
  test('lists once, naming its folder, keeps the listing until asked again, and answers null for a project with no folder', async () => {
    const { tests, listedCount } = harness();
    expect(await tests.tests(3)).toMatchObject({ folder: dir, errors: ['listing 1'] });
    expect((await tests.tests(3))?.errors).toEqual(['listing 1']);
    const [one, two] = await Promise.all([tests.tests(3, { refresh: true }), tests.tests(3, { refresh: true })]);
    expect(one).toBe(two);
    expect(listedCount()).toBe(2);
    expect(await tests.tests(9)).toBeNull();
  });

  test('names its folder as the runs in it name theirs, one folder linked twice taking one spelling', async () => {
    const link = `${dir}-link`;
    fs.symlinkSync(dir, link, 'junction');
    try {
      const tests = new DesktopTests({
        folders: () => [
          { id: 1, path: dir },
          { id: 3, path: link },
        ],
        list: async () => ({ tests: [], errors: [] }),
      });
      expect((await tests.tests(3))?.folder).toBe(dir);
    } finally {
      fs.rmSync(link, { force: true });
    }
  });

  test('says why a listing failed', async () => {
    const tests = new DesktopTests({
      folders: () => [{ id: 3, path: dir }],
      list: async () => {
        throw new Error('Playwright is not installed');
      },
    });
    expect(await tests.tests(3)).toMatchObject({ folder: dir, tests: [], error: 'Playwright is not installed' });
  });

  test('names a case whose spec is no file of the folder, which Playwright would read as a pattern', () => {
    const { tests } = harness();
    expect(tests.missingSpec(3, [CART, LOGIN])).toBeNull();
    expect(tests.missingSpec(3, [CART, { ...LOGIN, file: '.' }])).toBe('.');
    expect(tests.missingSpec(3, [{ ...LOGIN, file: 'tests' }])).toBe('tests');
    expect(tests.missingSpec(3, [{ ...LOGIN, file: 'tests/gone.spec.ts' }])).toBe('tests/gone.spec.ts');
  });

  test('runs cases in the main window, holding failures, under a title that says what runs', async () => {
    const { tests, started } = harness();
    expect(await tests.run(3, [CART])).toEqual({ ref: 'desktop-1' });
    expect(started).toEqual([{ title: 'Runs window: adds', cases: [CART], hold: true }]);
    expect(desktopTestsRunTitle([CART, LOGIN], true)).toBe('On change: 2 tests');
    expect(desktopTestsRunTitle([LOGIN], false)).toBe('Runs window: login.spec.ts');
    expect(
      desktopTestsRunTitle(
        [
          { ...LOGIN, project: 'chromium' },
          { ...LOGIN, project: 'firefox' },
        ],
        false,
      ),
    ).toBe('Runs window: login.spec.ts in 2 projects');
  });
});

describe('watch mode', () => {
  test('runs the watched tests whose spec reaches a changed file, and none for a file outside the suite', async () => {
    const h = harness();
    h.tests.watch(3, [CART, LOGIN, CART]);
    expect(h.tests.watched(3).cases).toEqual([CART, LOGIN]);
    h.change('node_modules/x/index.js');
    h.change('tests/money.ts');
    await h.settled();
    expect(h.started).toEqual([{ title: 'On change: adds', cases: [CART], hold: false }]);
  });

  test('runs each watched test whose coverage reached a changed file of the application, alone', async () => {
    const h = harness({
      'src/total.ts': [
        { file: 'e2e/tests/login.spec.ts', titles: ['login', 'signs in'] },
        { file: 'tests/cart.spec.ts', titles: ['removes'] },
        { file: 'tests/search.spec.ts', titles: ['finds'] },
      ],
    });
    h.tests.watch(3, [CART, LOGIN]);
    h.change('src/total.ts');
    h.change('src/README.md');
    await h.settled();
    expect(h.asked).toEqual(['src/total.ts']);
    expect(h.started.map((s) => s.cases)).toEqual([
      [{ file: 'tests/login.spec.ts', line: null, titles: ['login', 'signs in'], project: null }],
    ]);
  });

  test('narrows a watched describe to the reached tests the listing puts inside it, each by its line', () => {
    const describe: DesktopRunCase = { file: 'tests/cart.spec.ts', line: 2, titles: null, project: 'firefox' };
    const listed = (line: number, suite: string, suiteLine: number) => ({
      file: 'tests/cart.spec.ts',
      line,
      column: 3,
      title: 'adds',
      suites: [{ title: suite, line: suiteLine }],
      projects: ['firefox'],
      tags: [],
    });
    const reached = [
      { file: 'tests/cart.spec.ts', titles: ['cart', 'adds'] },
      { file: 'tests/cart.spec.ts', titles: ['carts', 'adds'] },
      { file: 'tests/cart.spec.ts', titles: ['cart', 'adds'] },
    ];
    expect(casesReached([describe], reached, [listed(3, 'cart', 2), listed(8, 'carts', 7)])).toEqual([
      { file: 'tests/cart.spec.ts', line: 3, titles: ['cart', 'adds'], project: 'firefox' },
    ]);
    expect(casesReached([describe], reached)).toEqual([]);
  });

  test('gathers the changes made while its run goes on into one run after it ends', async () => {
    const h = harness();
    h.tests.watch(3, [CART, LOGIN]);
    h.change('tests/money.ts');
    await h.settled();
    h.change('tests/login.spec.ts');
    await h.settled();
    h.change('tests/cart.spec.ts');
    await h.settled();
    expect(h.started).toHaveLength(1);
    h.tests.ended('desktop-1-unattended');
    await h.settled();
    expect(h.started.map((s) => s.cases)).toEqual([[CART], [LOGIN, CART]]);
  });

  test('runs the tests that failed last first, then those flaky in their history three times, then the rest', async () => {
    const SEARCH: DesktopRunCase = { file: 'tests/cart.spec.ts', line: 9, titles: ['searches'], project: 'chromium' };
    const h = harness(
      {},
      {
        history: [
          { file: 'tests/login.spec.ts', titles: ['Login', 'signs in'], status: 'failed' },
          { file: 'tests/cart.spec.ts', titles: ['adds'], status: 'flaky' },
        ],
      },
    );
    h.tests.watch(3, [CART, SEARCH, LOGIN]);
    h.change('tests/money.ts');
    h.change('tests/login.spec.ts');
    await h.settled();
    expect(h.started).toEqual([{ title: 'On change: login.spec.ts', cases: [LOGIN], hold: false }]);
    h.tests.ended('desktop-1-unattended');
    await h.settled();
    expect(h.started[1]).toEqual({ title: 'On change: adds ×3', cases: [CART], hold: false, repeatEach: 3 });
    // A change while the flaky test runs again joins the turn its results give it.
    h.change('tests/login.spec.ts');
    await h.settled();
    h.tests.ended('desktop-2-unattended');
    await h.settled();
    h.tests.ended('desktop-3');
    await h.settled();
    expect(h.started.slice(2).map((s) => s.cases)).toEqual([[LOGIN], [SEARCH]]);
  });

  test('gives each case the turn of the tests it holds, a describe by the listing', () => {
    const DESCRIBE: DesktopRunCase = { file: 'tests/login.spec.ts', line: 2, titles: null, project: null };
    const history: TestHistory[] = [
      { file: 'tests/login.spec.ts', titles: ['Login', 'signs in'], status: 'flaky' },
      { file: 'tests/cart.spec.ts', titles: ['adds'], status: 'failed' },
      { file: 'tests/cart.spec.ts', titles: ['pays'], status: 'flaky' },
    ];
    const listed = [
      {
        file: 'tests/login.spec.ts',
        line: 3,
        column: 3,
        title: 'signs in',
        suites: [{ title: 'Login', line: 2 }],
        projects: [],
        tags: [],
      },
    ];
    expect(watchOrder([LOGIN, CART, DESCRIBE], history, listed)).toEqual({
      failed: [CART],
      flaky: [LOGIN, DESCRIBE],
      rest: [],
    });
    expect(watchOrder([DESCRIBE], history)).toEqual({ failed: [], flaky: [], rest: [DESCRIBE] });
  });

  test('stops the run going on for a change when the watch says so, its tests going again first', async () => {
    const h = harness();
    expect(h.tests.watch(3, [CART, LOGIN], 'stop')?.busy).toBe('stop');
    // A watch told nothing of it keeps what it was told.
    expect(h.tests.watch(3, [CART, LOGIN])?.busy).toBe('stop');
    h.change('tests/money.ts');
    await h.settled();
    h.change('tests/login.spec.ts');
    await h.settled();
    expect(h.stopped).toEqual(['desktop-1']);
    expect(h.started).toHaveLength(1);
    h.tests.ended('desktop-1');
    await h.settled();
    expect(h.started.map((s) => s.cases)).toEqual([[CART], [CART, LOGIN]]);
    expect(h.tests.watch(3, [CART], 'queue')?.busy).toBe('queue');
  });

  test('stops a run a change asked to stop once the window has started it', async () => {
    const h = harness({}, { answerLater: true });
    h.tests.watch(3, [CART, LOGIN], 'stop');
    h.change('tests/money.ts');
    await h.settled();
    h.change('tests/login.spec.ts');
    await h.settled();
    expect(h.stopped).toEqual([]);
    h.answer();
    await h.settled();
    expect(h.stopped).toEqual(['desktop-1']);
  });

  test('asks again to stop a run the hub refused to stop, while it goes on', async () => {
    const h = harness({}, { refusedStops: 2 });
    h.tests.watch(3, [CART, LOGIN], 'stop');
    h.change('tests/money.ts');
    await h.settled();
    h.change('tests/login.spec.ts');
    await h.settled();
    expect(h.stopped).toEqual(['desktop-1', 'desktop-1', 'desktop-1']);
  });

  test('asks no more once the run it could not stop ended', async () => {
    const h = harness({}, { refusedStops: 100 });
    h.tests.watch(3, [CART, LOGIN], 'stop');
    h.change('tests/money.ts');
    await h.settled();
    h.change('tests/login.spec.ts');
    await new Promise((resolve) => setTimeout(resolve, 15));
    h.tests.ended('desktop-1');
    const asked = h.stopped.length;
    await h.settled();
    expect(h.stopped.length).toBeLessThanOrEqual(asked + 1);
    expect(h.started.map((s) => s.cases)).toEqual([[CART], [CART, LOGIN]]);
  });

  test('keeps what a change during a run does while the project watches nothing', () => {
    const h = harness();
    h.tests.watch(3, [CART], 'stop');
    expect(h.tests.watch(3, [], 'stop')?.busy).toBe('stop');
    expect(h.tests.watched(3).busy).toBe('stop');
    expect(h.tests.watch(3, [LOGIN])?.busy).toBe('stop');
  });

  test('sends back to their turn only the tests of a stopped run still watched', async () => {
    const h = harness();
    h.tests.watch(3, [CART, LOGIN], 'stop');
    h.change('tests/money.ts');
    await h.settled();
    h.tests.watch(3, [LOGIN]);
    h.change('tests/login.spec.ts');
    await h.settled();
    expect(h.stopped).toEqual(['desktop-1']);
    h.tests.ended('desktop-1');
    await h.settled();
    expect(h.started.map((s) => s.cases)).toEqual([[CART], [LOGIN]]);
  });

  test('stops watching the folder once it watches nothing', async () => {
    const h = harness();
    expect(h.tests.watch(3, [CART])?.cases).toEqual([CART]);
    expect(h.tests.watch(3, [])?.cases).toEqual([]);
    expect(h.closed.count).toBe(1);
    expect(h.tests.watch(9, [CART])).toBeNull();
  });

  test('watches again once asked after its watcher failed', () => {
    const h = harness();
    h.tests.watch(3, [CART]);
    h.watcher.emit('error', new Error('ENOSPC'));
    expect(h.tests.watched(3).error).toContain('ENOSPC');
    expect(h.tests.watch(3, [CART, LOGIN])).toMatchObject({ cases: [CART, LOGIN], error: null });
    expect(h.closed.watched).toBe(2);
  });

  test('hears the end of a run that ended before the window said it started', async () => {
    const h = harness({}, { answerLater: true });
    h.tests.watch(3, [CART, LOGIN]);
    h.change('tests/money.ts');
    await h.settled();
    h.tests.ended('desktop-1-unattended');
    h.answer();
    h.change('tests/login.spec.ts');
    await h.settled();
    h.answer();
    expect(h.started.map((s) => s.cases)).toEqual([[CART], [LOGIN]]);
  });

  test('lets the next turn go once its run has gone a while with no end said', async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      h.tests.watch(3, [CART, LOGIN]);
      h.change('tests/money.ts');
      await vi.advanceTimersByTimeAsync(50);
      h.change('tests/login.spec.ts');
      await vi.advanceTimersByTimeAsync(50);
      expect(h.started.map((s) => s.cases)).toEqual([[CART]]);
      await vi.advanceTimersByTimeAsync(WATCH_RUN_STALE_MS);
      expect(h.started.map((s) => s.cases)).toEqual([[CART], [LOGIN]]);
    } finally {
      vi.useRealTimers();
    }
  });

  test('keeps the other turns queued when the window refuses a run, for the next change', async () => {
    const h = harness();
    const refused: string[] = [];
    const tests = new DesktopTests({
      folders: () => [{ id: 3, path: dir }],
      start: async (start) => {
        refused.push(start.title);
        return refused.length === 1 ? { refused: 'No window of the desktop app is open.' } : { ref: 'desktop-9' };
      },
      watch: (_folder, listener) => {
        change = listener;
        return h.watcher;
      },
      reach: async () => [],
      history: async () => [{ file: 'tests/login.spec.ts', titles: ['signs in'], status: 'failed' }],
      settleMs: 10,
    });
    let change: (file: string | null) => void = () => {};
    tests.watch(3, [CART, LOGIN]);
    change('tests/money.ts');
    change('tests/login.spec.ts');
    await h.settled();
    expect(refused).toEqual(['On change: login.spec.ts']);
    change('tests/money.ts');
    await h.settled();
    expect(refused).toEqual(['On change: login.spec.ts', 'On change: adds']);
  });

  test('watches each folder but the packages and the outputs on Linux, a new one as it appears', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-watch-tree-')));
    fs.mkdirSync(path.join(root, 'src'));
    fs.mkdirSync(path.join(root, 'node_modules', 'x'), { recursive: true });
    const heard = new Set<string | null>();
    const watcher = watchTree(root, (file) => heard.add(file), 'linux');
    const until = async (file: string) => {
      for (let i = 0; i < 50 && !heard.has(file); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    };
    try {
      fs.writeFileSync(path.join(root, 'node_modules', 'x', 'index.js'), '1');
      fs.writeFileSync(path.join(root, 'src', 'total.ts'), '1');
      await until(path.join('src', 'total.ts'));
      fs.mkdirSync(path.join(root, 'src', 'cart'));
      await until(path.join('src', 'cart'));
      fs.writeFileSync(path.join(root, 'src', 'cart', 'money.ts'), '1');
      await until(path.join('src', 'cart', 'money.ts'));
      expect(heard).toContain(path.join('src', 'total.ts'));
      expect(heard).toContain(path.join('src', 'cart', 'money.ts'));
      expect([...heard].some((file) => file?.startsWith('node_modules'))).toBe(false);
    } finally {
      watcher.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('leaves out the folders a run writes and the packages', () => {
    expect(isSuiteChange('tests/cart.spec.ts')).toBe(true);
    for (const file of ['node_modules/a.js', 'test-results/x/trace.zip', 'playwright-report/index.html', '.git/HEAD']) {
      expect(isSuiteChange(file)).toBe(false);
    }
  });
});

describe('a run of the Runs window’s tests, as the window starts it', () => {
  test('reads its cases, and runs each in its project alone, a test by its line and title', () => {
    const run = desktopAgentRunOf({
      id: 'b'.repeat(32),
      projectId: 3,
      file: CART.file,
      line: CART.line,
      testTitle: CART.titles,
      headed: false,
      hold: true,
      title: 'Runs window: 2 tests',
      cases: [CART, LOGIN],
    });
    expect(run?.cases).toEqual([CART, LOGIN]);
    const input = desktopAgentRunInput(run!);
    expect(buildLocalRunPlan(input.cases, input.options).map((step) => step.args)).toEqual([
      ['tests/cart.spec.ts:3', '--grep=cart\\.spec\\.ts( @[^ ]+)* adds( @[^ ]+)*($)', '--project=chromium'],
      ['tests/login.spec.ts'],
    ]);
  });

  test('repeats each case when the run says, from 2 to 3 times, and only a run of cases', () => {
    const base = {
      id: 'c'.repeat(32),
      projectId: 3,
      file: LOGIN.file,
      line: null,
      testTitle: null,
      headed: false,
      hold: false,
      title: 'On change: login.spec.ts ×3',
    };
    const run = desktopAgentRunOf({ ...base, cases: [LOGIN], repeatEach: 3 });
    expect(run?.repeatEach).toBe(3);
    const input = desktopAgentRunInput(run!);
    expect(buildLocalRunPlan(input.cases, input.options).map((step) => step.args)).toEqual([
      ['tests/login.spec.ts', '--repeat-each=3', '--retries=0'],
    ]);
    for (const repeatEach of [1, 4, 2.5, '3']) {
      expect(desktopAgentRunOf({ ...base, cases: [LOGIN], repeatEach })).toBeNull();
    }
    expect(desktopAgentRunOf({ ...base, repeatEach: 3 })).toBeNull();
  });

  test('runs a test watch mode narrowed by its coverage by its title, the spec named without a line', () => {
    const narrowed: DesktopRunCase = {
      file: 'tests/login.spec.ts',
      line: null,
      titles: ['login', 'signs in'],
      project: null,
    };
    const run = desktopAgentRunOf({
      id: 'c'.repeat(32),
      projectId: 3,
      file: narrowed.file,
      line: null,
      testTitle: narrowed.titles,
      headed: false,
      hold: false,
      title: 'On change: signs in',
      cases: [narrowed],
    });
    const input = desktopAgentRunInput(run!);
    expect(buildLocalRunPlan(input.cases, input.options).map((step) => step.args)).toEqual([
      ['tests/login.spec.ts', '--grep=login\\.spec\\.ts( @[^ ]+)* login( @[^ ]+)* signs in( @[^ ]+)*($)'],
    ]);
  });

  test('refuses a case that leaves the folder, starts with a dash or names no file', () => {
    for (const bad of [
      { ...LOGIN, file: '../x.spec.ts' },
      { ...LOGIN, file: '-x' },
      { ...LOGIN, file: '/etc/x' },
      { ...LOGIN, file: '' },
    ]) {
      expect(desktopTestsBodyOf({ projectId: 3, cases: [bad] })).toBeNull();
    }
    expect(desktopTestsBodyOf({ projectId: 3, cases: [] })).toBeNull();
    expect(desktopTestsBodyOf({ projectId: 3, cases: [] }, { empty: true })).toEqual({ projectId: 3, cases: [] });
    expect(desktopTestsBodyOf({ projectId: 3, cases: [], busy: 'stop' }, { empty: true })).toEqual({
      projectId: 3,
      cases: [],
      busy: 'stop',
    });
    expect(desktopTestsBodyOf({ projectId: 3, cases: [], busy: 'halt' }, { empty: true })).toBeNull();
  });
});

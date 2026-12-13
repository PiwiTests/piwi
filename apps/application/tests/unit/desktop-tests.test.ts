import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import type { FSWatcher } from 'node:fs';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { desktopAgentRunOf } from '#shared/desktop-agent-runs';
import { desktopTestsBodyOf, desktopTestsRunTitle, type DesktopRunCase } from '#shared/desktop-tests';
import { buildLocalRunPlan } from '../../app/utils/local-run-args';
import { desktopAgentRunInput } from '../../app/utils/desktop-agent-run';
import { DesktopTests, casesReached, isSuiteChange, type ReachedTest } from '../../server/utils/desktop-tests';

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
function harness(reach: Record<string, ReachedTest[]> = {}) {
  const asked: string[] = [];
  const started: Array<{ title: string; cases: DesktopRunCase[]; hold: boolean }> = [];
  const watcher = Object.assign(new EventEmitter(), { close: () => (closed.count += 1) }) as unknown as FSWatcher;
  const closed = { count: 0 };
  let change: (file: string | null) => void = () => {};
  let listed = 0;
  const tests = new DesktopTests({
    folders: () => [{ id: 3, path: dir }],
    list: async () => {
      listed += 1;
      return { tests: [], errors: [`listing ${listed}`] };
    },
    start: async (start) => {
      started.push({ title: start.title, cases: start.cases ?? [], hold: start.hold });
      return { ref: `desktop-${started.length}` };
    },
    watch: (_folder, listener) => {
      change = listener;
      return watcher;
    },
    reach: async (_projectId, file) => {
      asked.push(file);
      return reach[file] ?? [];
    },
    settleMs: 10,
  });
  const settled = () => new Promise((resolve) => setTimeout(resolve, 40));
  return {
    tests,
    started,
    asked,
    closed,
    change: (file: string | null) => change(file),
    settled,
    listedCount: () => listed,
  };
}

describe('the tests of a linked folder', () => {
  test('lists once, keeps the listing until asked again, and answers null for a project with no folder', async () => {
    const { tests, listedCount } = harness();
    expect((await tests.tests(3))?.errors).toEqual(['listing 1']);
    expect((await tests.tests(3))?.errors).toEqual(['listing 1']);
    const [one, two] = await Promise.all([tests.tests(3, { refresh: true }), tests.tests(3, { refresh: true })]);
    expect(one).toBe(two);
    expect(listedCount()).toBe(2);
    expect(await tests.tests(9)).toBeNull();
  });

  test('says why a listing failed', async () => {
    const tests = new DesktopTests({
      folders: () => [{ id: 3, path: dir }],
      list: async () => {
        throw new Error('Playwright is not installed');
      },
    });
    expect(await tests.tests(3)).toMatchObject({ tests: [], error: 'Playwright is not installed' });
  });

  test('runs cases in the main window, holding failures, under a title that says what runs', async () => {
    const { tests, started } = harness();
    expect(await tests.run(3, [CART])).toEqual({ ref: 'desktop-1' });
    expect(started).toEqual([{ title: 'Runs window: adds', cases: [CART], hold: true }]);
    expect(desktopTestsRunTitle([CART, LOGIN], true)).toBe('On change: 2 tests');
    expect(desktopTestsRunTitle([LOGIN], false)).toBe('Runs window: login.spec.ts');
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

  test('narrows a watched describe to the reached tests inside it, in its project', () => {
    const describe: DesktopRunCase = { file: 'tests/cart.spec.ts', line: 2, titles: ['cart'], project: 'firefox' };
    expect(
      casesReached(
        [describe],
        [
          { file: 'tests/cart.spec.ts', titles: ['cart', 'adds'] },
          { file: 'tests/cart.spec.ts', titles: ['carts', 'adds'] },
          { file: 'tests/cart.spec.ts', titles: ['cart', 'adds'] },
        ],
      ),
    ).toEqual([{ file: 'tests/cart.spec.ts', line: null, titles: ['cart', 'adds'], project: 'firefox' }]);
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

  test('stops watching the folder once it watches nothing', async () => {
    const h = harness();
    const heard: number[] = [];
    h.tests.onWatch((watch) => heard.push(watch.cases.length));
    h.tests.watch(3, [CART]);
    h.tests.watch(3, []);
    expect(h.closed.count).toBe(1);
    expect(heard).toEqual([1, 0]);
    expect(h.tests.watch(9, [CART])).toBeNull();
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
  });
});

/**
 * The Runs window's Tests panel: a linked folder's tests as a tree (folders, spec, `describe` blocks, test, and a
 * test's projects when it runs in several), filtered by the test lists' search (`#shared/test-search`), by the last
 * result of each test in the runs the desktop app's hub holds, and by what the team instance's results say of it, each
 * test running now in a live run marked. Each node names the cases a run of it takes (`DesktopRunCase`): the node in
 * every project, or in each project the panel shows of it alone when the filters leave out some of its tests'
 * projects; a folder, its specs'. Watch mode keeps each case by its key.
 */
import type { HubAttempt } from '@piwitests/core/run-hub';
import type { RunAttempts } from '@piwitests/run-model/timeline';
import {
  desktopRunCaseKey,
  storedTurnsOfFile,
  type DesktopListedTest,
  type DesktopRunCase,
  type StoredTestTurn,
  type TeamTestHistory,
} from '#shared/desktop-tests';
import type { TestSearchField, TestSearchSubject, TestSearchValues } from '#shared/test-search';

/** The qualifiers the panel's search box understands. */
export const DESKTOP_TESTS_SEARCH_FIELDS: readonly TestSearchField[] = ['file', 'describe', 'title', 'tag', 'browser'];

/** The last result of a test here. */
export type DesktopTestResult = 'passed' | 'failed' | 'skipped';

/** What the team instance's results say of a test: failed last, or flaky among its latest executions. */
export type DesktopTeamResult = StoredTestTurn['status'];

/** Which last result the panel shows: here, or on the team instance. */
export type DesktopTestsShown = 'all' | 'failed' | 'passed' | 'notRun' | 'teamFailed' | 'teamFlaky';

/** A test's last attempt here: its result, and how long it took in ms, its pauses left out. */
export interface DesktopTestRun {
  result: DesktopTestResult;
  ms: number;
}

export interface DesktopTestNode {
  key: string;
  kind: 'folder' | 'file' | 'describe' | 'test' | 'project';
  /** A folder's path under the one above it, a spec's path (its file name once under a folder), a title, a project. */
  label: string;
  /** The spec the node is in, from the linked folder; null for a folder. */
  file: string | null;
  /** From 1; null for a spec and a folder. */
  line: number | null;
  /** What a run of the node takes, and watch mode keeps (`desktopRunCaseKey`): one case, or one per project shown. */
  cases: DesktopRunCase[];
  /** The tests under it, a test counting once. */
  tests: number;
  /** The worst last result under it: failed, then passed, then skipped; null when none ran here. */
  result: DesktopTestResult | null;
  /** The worst the team instance says of the tests under it: failed, then flaky; null when it says neither. */
  team: DesktopTeamResult | null;
  /** The tests under it whose last result here failed. */
  failed: number;
  /** The tests under it a live run runs now. */
  running: number;
  /** How long a test's last attempt here took, the longest of its projects shown; null for any other node. */
  ms: number | null;
  /** A test's tags, as Playwright lists them; none for any other node. */
  tags: string[];
  children: DesktopTestNode[];
}

/** The joiner of a test's title path, as the hub names an attempt (`HubAttempt.title`). */
const TITLE_JOINER = ' › ';

const RANK: Record<DesktopTestResult, number> = { failed: 3, passed: 2, skipped: 1 };

function worst(a: DesktopTestResult | null, b: DesktopTestResult | null): DesktopTestResult | null {
  if (!a) return b;
  if (!b) return a;
  return RANK[a] >= RANK[b] ? a : b;
}

/**
 * The cases a run of a node takes: the node in the projects a run without `--project` runs, or, when the projects shown
 * of its tests are fewer than those its tests run in, the node in each project shown, by name.
 */
function nodeCases(base: Omit<DesktopRunCase, 'project'>, shown: ReadonlySet<string>, listed: ReadonlySet<string>) {
  if (shown.size === listed.size || [...shown].some((p) => p === '')) return [{ ...base, project: null }];
  return [...shown].sort().map((project) => ({ ...base, project }));
}

/** The keys of the spec node and of each `describe` node above a test, outermost first. */
function containerKeys(test: DesktopListedTest): string[] {
  return [
    `file\x1f${test.file}`,
    ...test.suites.map(
      (_suite, i) =>
        `describe\x1f${test.file}\x1f${test.suites
          .slice(0, i + 1)
          .map((s) => `${s.line}\x1e${s.title}`)
          .join('\x1f')}`,
    ),
  ];
}

/** An attempt's result once it ended; null while it runs. */
function attemptResult(attempt: HubAttempt): DesktopTestResult | null {
  if (attempt.ended === null) return null;
  if (attempt.status === 'skipped') return 'skipped';
  return attempt.ok ? 'passed' : 'failed';
}

/** The key a result is kept by: the project, the spec (empty when the attempt names none), then a title path. */
const resultKey = (project: string, file: string, titles: readonly string[]) =>
  `${project}\x1f${file}\x1f${titles.join(TITLE_JOINER)}`;

/** A spec's path and each of its tails, longest first: `e2e/tests/a.spec.ts`, `tests/a.spec.ts`, `a.spec.ts`. */
const fileTails = (file: string) => file.split('/').map((_part, i, parts) => parts.slice(i).join('/'));

/** The folders the runs the hub holds ran in, for the panel's linked folder. */
export interface DesktopRunFolders {
  /** The linked folder, absolute (`DesktopTestsAnswer.folder`); null when the listing names none. */
  folder: string | null;
  /** The folder each run ran in, by ref (`HubSession.root`); absent or null when the hub does not know it. */
  roots: Readonly<Record<string, string | null>>;
}

/**
 * Where a run sits for the linked folder: the path an attempt's spec needs before it when the run ran in the folder or
 * below it (`prefix`, empty for the folder), or the path to take off it when the run ran in a folder holding it
 * (`strip`); null for a run of another folder, undefined when the run's folder or the linked folder is unknown.
 */
type RunPlace = { prefix: string } | { strip: string } | null | undefined;

/** A folder's path with forward slashes, without a trailing one, its drive letter lower case. */
function folderPath(folder: string): string {
  const slashed = folder.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:/.test(slashed) ? slashed[0]!.toLowerCase() + slashed.slice(1) : slashed;
}

function runPlace(folders: DesktopRunFolders, ref: string): RunPlace {
  const root = folders.roots[ref];
  if (!folders.folder || !root) return undefined;
  const linked = folderPath(folders.folder);
  const ran = folderPath(root);
  if (ran === linked) return { prefix: '' };
  if (ran.startsWith(`${linked}/`)) return { prefix: `${ran.slice(linked.length + 1)}/` };
  if (linked.startsWith(`${ran}/`)) return { strip: `${linked.slice(ran.length + 1)}/` };
  return null;
}

/**
 * The keys an attempt is kept by. One that names its spec, of a run whose folder is known, is kept by that spec from
 * the linked folder, and by none when the spec is outside it. With the folder unknown, each tail of its spec's path is
 * a key, since the run's folder can sit above the linked one. One that names no spec is kept by each tail of its title
 * path, which names the test from its spec or its root.
 */
function attemptKeys(attempt: HubAttempt, place: RunPlace): string[] {
  const titles = attempt.title.split(TITLE_JOINER);
  if (attempt.file && place) {
    const file =
      'prefix' in place
        ? place.prefix + attempt.file
        : attempt.file.startsWith(place.strip)
          ? attempt.file.slice(place.strip.length)
          : null;
    return file ? [resultKey(attempt.project, file, titles)] : [];
  }
  if (attempt.file) return fileTails(attempt.file).map((file) => resultKey(attempt.project, file, titles));
  return titles.map((_title, i) => resultKey(attempt.project, '', titles.slice(i)));
}

/** The keys a listed test in a project is found by, its spec's first. */
function testKeys(test: DesktopListedTest, project: string): [string, string] {
  const titles = [...test.suites.map((s) => s.title), test.title];
  return [resultKey(project, test.file, titles), resultKey(project, '', titles)];
}

/**
 * The last attempt of each test in the runs the hub holds, by project, spec and title path (`attemptKeys`), the latest
 * attempt to end winning. Only the runs of the linked folder, of a folder in it or of a folder holding it count.
 */
export function desktopLastResults(
  runs: Record<string, RunAttempts>,
  folders: DesktopRunFolders,
): Map<string, DesktopTestRun> {
  const latest = new Map<string, { at: number; run: DesktopTestRun }>();
  for (const [ref, run] of Object.entries(runs)) {
    const place = runPlace(folders, ref);
    if (place === null) continue;
    for (const attempt of run.attempts) {
      const result = attemptResult(attempt);
      if (!result || attempt.ended === null) continue;
      const at = run.started + attempt.ended;
      const ms = Math.max(0, attempt.ended - attempt.began - attempt.pausedMs);
      for (const key of attemptKeys(attempt, place)) {
        const kept = latest.get(key);
        if (!kept || kept.at <= at) latest.set(key, { at, run: { result, ms } });
      }
    }
  }
  return new Map([...latest].map(([key, { run }]) => [key, run]));
}

/** The last attempt of a listed test in a project here; null when it did not run. */
export function desktopTestRun(
  results: ReadonlyMap<string, DesktopTestRun>,
  test: DesktopListedTest,
  project: string,
): DesktopTestRun | null {
  const [inSpec, inRoot] = testKeys(test, project);
  return results.get(inSpec) ?? results.get(inRoot) ?? null;
}

/** The last result of a listed test in a project here; null when it did not run. */
export function desktopTestResult(
  results: ReadonlyMap<string, DesktopTestRun>,
  test: DesktopListedTest,
  project: string,
): DesktopTestResult | null {
  return desktopTestRun(results, test, project)?.result ?? null;
}

/**
 * The keys of the tests the runs `live` says go on are running now, as `desktopLastResults` keeps them and from the
 * runs it counts.
 */
export function desktopRunningTests(
  runs: Record<string, RunAttempts>,
  live: (ref: string) => boolean,
  folders: DesktopRunFolders,
): Set<string> {
  const running = new Set<string>();
  for (const [ref, run] of Object.entries(runs)) {
    const place = runPlace(folders, ref);
    if (!live(ref) || place === null) continue;
    for (const attempt of run.attempts) {
      if (attempt.ended === null) for (const key of attemptKeys(attempt, place)) running.add(key);
    }
  }
  return running;
}

const isRunning = (running: ReadonlySet<string>, test: DesktopListedTest, project: string) =>
  testKeys(test, project).some((key) => running.has(key));

/** A listed test in one project as the search reads it. */
export function desktopTestSubject(test: DesktopListedTest, project: string): TestSearchSubject {
  return {
    title: test.title,
    suitePath: test.suites.map((s) => s.title),
    filePath: test.file,
    tags: test.tags.map((t) => t.replace(/^@/, '')),
    browser: project || null,
  };
}

/** The values each qualifier can take in a listing, for the search box's completion. */
export function desktopTestsSearchValues(tests: readonly DesktopListedTest[]): TestSearchValues {
  const count = (values: string[]) => {
    const counts = new Map<string, number>();
    for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
    return [...counts].map(([value, n]) => ({ value, count: n })).sort((a, b) => a.value.localeCompare(b.value));
  };
  return {
    file: count(tests.map((t) => t.file)),
    tag: count(tests.flatMap((t) => t.tags.map((tag) => tag.replace(/^@/, '')))),
    browser: count(tests.flatMap((t) => t.projects.filter(Boolean))),
  };
}

/**
 * What the team instance's results say of each listed test: its tests are matched by spec, as `storedTurnsOfFile`
 * matches a spec of the linked folder, and by title path. The answer of a spec is kept for the next test of it.
 */
export function desktopTeamResults(
  history: Pick<TeamTestHistory, 'tests' | 'files'>,
): (test: DesktopListedTest) => DesktopTeamResult | null {
  const byTail = new Map<string, StoredTestTurn[]>();
  for (const test of history.tests) {
    for (const tail of fileTails(test.filePath)) {
      const listed = byTail.get(tail);
      if (listed) listed.push(test);
      else byTail.set(tail, [test]);
    }
  }
  const pathsByTail = new Map<string, string[]>();
  for (const file of history.files) {
    for (const tail of fileTails(file)) {
      const listed = pathsByTail.get(tail);
      if (listed) listed.push(file);
      else pathsByTail.set(tail, [file]);
    }
  }
  const byFile = new Map<string, Map<string, DesktopTeamResult>>();
  return (test) => {
    let titles = byFile.get(test.file);
    if (!titles) {
      titles = new Map();
      for (const stored of storedTurnsOfFile(test.file, byTail.get(test.file) ?? [], pathsByTail.get(test.file))) {
        const key = stored.titles.join(TITLE_JOINER);
        if (titles.get(key) !== 'failed') titles.set(key, stored.status);
      }
      byFile.set(test.file, titles);
    }
    return titles.get([...test.suites.map((s) => s.title), test.title].join(TITLE_JOINER)) ?? null;
  };
}

const worstTeam = (a: DesktopTeamResult | null, b: DesktopTeamResult | null): DesktopTeamResult | null =>
  a === 'failed' || b === 'failed' ? 'failed' : (a ?? b);

/** Whether a test, by its result here and the team instance's, is one the panel shows. */
function shownResult(
  result: DesktopTestResult | null,
  team: DesktopTeamResult | null,
  shown: DesktopTestsShown,
): boolean {
  if (shown === 'all') return true;
  if (shown === 'notRun') return result === null;
  if (shown === 'teamFailed') return team === 'failed';
  if (shown === 'teamFlaky') return team === 'flaky';
  return result === shown;
}

/** Every way the panel shows the tests, but all of them. */
const SHOWN_FILTERS = ['failed', 'passed', 'notRun', 'teamFailed', 'teamFlaky'] as const;

/**
 * How many tests the search keeps that each result filter would show: a test counts once in a filter when one of its
 * projects the search keeps passes it.
 */
export function desktopShownCounts(
  tests: readonly DesktopListedTest[],
  options: {
    matches?: (subject: TestSearchSubject) => boolean;
    results?: ReadonlyMap<string, DesktopTestRun>;
    team?: (test: DesktopListedTest) => DesktopTeamResult | null;
  } = {},
): Record<DesktopTestsShown, number> {
  const { matches = () => true, results = new Map(), team: teamOf = () => null } = options;
  const counts: Record<DesktopTestsShown, number> = {
    all: 0,
    failed: 0,
    passed: 0,
    notRun: 0,
    teamFailed: 0,
    teamFlaky: 0,
  };
  for (const test of tests) {
    const projects = (test.projects.length ? test.projects : ['']).filter((project) =>
      matches(desktopTestSubject(test, project)),
    );
    if (!projects.length) continue;
    counts.all += 1;
    const team = teamOf(test);
    const projectResults = projects.map((project) => desktopTestResult(results, test, project));
    for (const shown of SHOWN_FILTERS) {
      if (projectResults.some((result) => shownResult(result, team, shown))) counts[shown] += 1;
    }
  }
  return counts;
}

/** A spec, a `describe` block or a folder with nothing under it yet. */
function container(
  key: string,
  kind: 'folder' | 'file' | 'describe',
  label: string,
  file: string | null,
  line: number | null,
): DesktopTestNode {
  return {
    key,
    kind,
    label,
    file,
    line,
    cases: [],
    tests: 0,
    result: null,
    team: null,
    failed: 0,
    running: 0,
    ms: null,
    tags: [],
    children: [],
  };
}

/** Cases once each, in their first order. */
function uniqueCases(cases: readonly DesktopRunCase[]): DesktopRunCase[] {
  return [...new Map(cases.map((c) => [desktopRunCaseKey(c), c])).values()];
}

/**
 * The tree of the tests a project of the listing keeps: those `matches` takes in a project whose last result `shown`
 * takes. Specs in path order, the rest in their order in the spec.
 */
export function desktopTestsTree(
  tests: readonly DesktopListedTest[],
  options: {
    matches?: (subject: TestSearchSubject) => boolean;
    shown?: DesktopTestsShown;
    results?: ReadonlyMap<string, DesktopTestRun>;
    /** What the team instance says of a test (`desktopTeamResults`). */
    team?: (test: DesktopListedTest) => DesktopTeamResult | null;
    /** The tests running now (`desktopRunningTests`). */
    running?: ReadonlySet<string>;
  } = {},
): DesktopTestNode[] {
  const {
    matches = () => true,
    shown = 'all',
    results = new Map(),
    team: teamOf = () => null,
    running = new Set(),
  } = options;
  const files = new Map<string, DesktopTestNode>();
  const blocks = new Map<string, DesktopTestNode>();
  /** The projects every test of each spec and block runs in, shown or not, by the node's key. */
  const runsIn = new Map<string, Set<string>>();
  for (const test of tests) {
    for (const key of containerKeys(test)) {
      let projects = runsIn.get(key);
      if (!projects) runsIn.set(key, (projects = new Set()));
      for (const project of test.projects.length ? test.projects : ['']) projects.add(project);
    }
  }
  /** Each spec's and block's projects shown of its tests. */
  const projectsOf = new Map<DesktopTestNode, { file: string; shown: Set<string> }>();
  const above = (node: DesktopTestNode, file: string) => {
    let sets = projectsOf.get(node);
    if (!sets) projectsOf.set(node, (sets = { file, shown: new Set() }));
    return sets;
  };
  for (const test of tests) {
    const listed = test.projects.length ? test.projects : [''];
    const team = teamOf(test);
    const projects = listed.filter((project) => {
      return (
        matches(desktopTestSubject(test, project)) &&
        shownResult(desktopTestResult(results, test, project), team, shown)
      );
    });
    if (!projects.length) continue;
    const [fileKey, ...blockKeys] = containerKeys(test);
    let file = files.get(test.file);
    if (!file) {
      file = container(fileKey!, 'file', test.file, test.file, null);
      files.set(test.file, file);
    }
    const path: DesktopTestNode[] = [file];
    let parent = file;
    test.suites.forEach((suite, i) => {
      const key = blockKeys[i]!;
      let block = blocks.get(key);
      if (!block) {
        block = container(key, 'describe', suite.title, test.file, suite.line);
        blocks.set(key, block);
        parent.children.push(block);
      }
      path.push(block);
      parent = block;
    });
    const titles = [...test.suites.map((s) => s.title), test.title];
    const projectRuns = projects.map((project) => desktopTestRun(results, test, project));
    const projectRunning = projects.map((project) => isRunning(running, test, project));
    const result = projectRuns.reduce<DesktopTestResult | null>((a, run) => worst(a, run?.result ?? null), null);
    const ran = projectRuns.filter((run) => run !== null);
    const nowRunning = projectRunning.some(Boolean) ? 1 : 0;
    const failed = result === 'failed' ? 1 : 0;
    const node: DesktopTestNode = {
      key: `test\x1f${test.file}\x1f${test.line}\x1f${titles.join('\x1f')}`,
      kind: 'test',
      label: test.title,
      file: test.file,
      line: test.line,
      cases: nodeCases({ file: test.file, line: test.line, titles }, new Set(projects), new Set(listed)),
      tests: 1,
      result,
      team,
      failed,
      running: nowRunning,
      ms: ran.length ? Math.max(...ran.map((run) => run.ms)) : null,
      tags: test.tags,
      children:
        test.projects.length > 1
          ? projects.map((project, i) => ({
              key: `project\x1f${test.file}\x1f${test.line}\x1f${titles.join('\x1f')}\x1d${project}`,
              kind: 'project' as const,
              label: project,
              file: test.file,
              line: test.line,
              cases: [{ file: test.file, line: test.line, titles, project }],
              tests: 1,
              result: projectRuns[i]?.result ?? null,
              team,
              failed: projectRuns[i]?.result === 'failed' ? 1 : 0,
              running: projectRunning[i] ? 1 : 0,
              ms: projectRuns[i]?.ms ?? null,
              tags: [],
              children: [],
            }))
          : [],
    };
    parent.children.push(node);
    for (const node of path) {
      node.tests += 1;
      node.failed += failed;
      node.running += nowRunning;
      node.result = worst(node.result, result);
      node.team = worstTeam(node.team, team);
      const sets = above(node, test.file);
      for (const project of projects) sets.shown.add(project);
    }
  }
  for (const [node, sets] of projectsOf) {
    node.cases = nodeCases({ file: sets.file, line: node.line, titles: null }, sets.shown, runsIn.get(node.key)!);
  }
  return [...files.values()].sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * The specs of a tree under their folders: a folder of each directory of their paths, a folder holding one folder alone
 * taking it in (`e2e/tests`), each spec named by its file name. Folders first, then specs, each by name. A folder runs
 * its specs' cases.
 */
export function desktopTestsByFolder(specs: readonly DesktopTestNode[]): DesktopTestNode[] {
  interface Dir {
    dirs: Map<string, Dir>;
    specs: DesktopTestNode[];
  }
  const root: Dir = { dirs: new Map(), specs: [] };
  for (const spec of specs) {
    const parts = spec.label.split('/');
    const name = parts.pop()!;
    let dir = root;
    for (const part of parts) {
      let next = dir.dirs.get(part);
      if (!next) dir.dirs.set(part, (next = { dirs: new Map(), specs: [] }));
      dir = next;
    }
    dir.specs.push({ ...spec, label: name });
  }
  const byLabel = (a: DesktopTestNode, b: DesktopTestNode) => a.label.localeCompare(b.label);
  const nodesOf = (dir: Dir, path: string): DesktopTestNode[] => {
    const folders = [...dir.dirs].map(([name, sub]) => {
      let label = name;
      let at = sub;
      while (!at.specs.length && at.dirs.size === 1) {
        const [next, deeper] = [...at.dirs][0]!;
        label = `${label}/${next}`;
        at = deeper;
      }
      const full = path ? `${path}/${label}` : label;
      const folder = container(`folder\x1f${full}`, 'folder', label, null, null);
      folder.children = nodesOf(at, full);
      for (const child of folder.children) {
        folder.tests += child.tests;
        folder.failed += child.failed;
        folder.running += child.running;
        folder.result = worst(folder.result, child.result);
        folder.team = worstTeam(folder.team, child.team);
      }
      folder.cases = uniqueCases(folder.children.flatMap((child) => child.cases));
      return folder;
    });
    return [...folders.sort(byLabel), ...dir.specs.sort(byLabel)];
  };
  return nodesOf(root, '');
}

/** A node shown in the panel's list: its depth, whether it is open, and where it sits among its siblings. */
export interface DesktopTestRow {
  node: DesktopTestNode;
  depth: number;
  open: boolean;
  /** The row of the node above it; -1 at the top. */
  parent: number;
  /** How many siblings it has, itself included, and its place among them, from 1. */
  size: number;
  position: number;
}

/** The rows the panel shows: every node under an open one, as `isOpen` says. */
export function desktopTestRows(
  nodes: readonly DesktopTestNode[],
  isOpen: (node: DesktopTestNode) => boolean,
): DesktopTestRow[] {
  const rows: DesktopTestRow[] = [];
  const walk = (list: readonly DesktopTestNode[], depth: number, parent: number) => {
    list.forEach((node, i) => {
      const open = node.children.length > 0 && isOpen(node);
      const at = rows.push({ node, depth, open, parent, size: list.length, position: i + 1 }) - 1;
      if (open) walk(node.children, depth + 1, at);
    });
  };
  walk(nodes, 0, -1);
  return rows;
}

/** The key of every node with nodes under it, or of those `only` takes. */
export function desktopContainerKeys(
  nodes: readonly DesktopTestNode[],
  only: (node: DesktopTestNode) => boolean = () => true,
): string[] {
  const keys: string[] = [];
  const walk = (list: readonly DesktopTestNode[]) => {
    for (const node of list) {
      if (!node.children.length) continue;
      if (only(node)) keys.push(node.key);
      walk(node.children);
    }
  };
  walk(nodes);
  return keys;
}

/** How many tests each node with nodes under it holds, by its key. */
export function desktopTestCounts(nodes: readonly DesktopTestNode[]): Map<string, number> {
  const counts = new Map<string, number>();
  const walk = (list: readonly DesktopTestNode[]) => {
    for (const node of list) {
      if (!node.children.length) continue;
      counts.set(node.key, node.tests);
      walk(node.children);
    }
  };
  walk(nodes);
  return counts;
}

/**
 * What **Run all** takes: every node of the tree, or, while the filters leave some tests out, each node whose tests
 * they all show (`whole`, the tests each node holds without filters: `desktopTestCounts`), else each test they show, in
 * the projects they show of it.
 */
export function desktopRunAllCases(
  nodes: readonly DesktopTestNode[],
  whole: ReadonlyMap<string, number> | null,
): DesktopRunCase[] {
  if (!whole) return uniqueCases(nodes.flatMap((node) => node.cases));
  const cases: DesktopRunCase[] = [];
  const walk = (list: readonly DesktopTestNode[]) => {
    for (const node of list) {
      if (node.kind === 'test' || whole.get(node.key) === node.tests) cases.push(...node.cases);
      else walk(node.children);
    }
  };
  walk(nodes);
  return uniqueCases(cases);
}

/** The key of a case in every project. */
const everyProjectKey = (c: DesktopRunCase) => desktopRunCaseKey({ ...c, project: null });

/** Whether a node is watched: each of its cases is among the watched ones, by itself or in every project. */
export function isWatchedNode(node: DesktopTestNode, watched: ReadonlySet<string>): boolean {
  return node.cases.every((c) => watched.has(desktopRunCaseKey(c)) || watched.has(everyProjectKey(c)));
}

/**
 * The watched `cases` once the watch of `node` is turned over, and whether it is now on. Off, the node's cases go, and
 * the node in every project; on, its cases join, and in every project they replace the node in each project.
 */
export function toggledWatch(
  node: DesktopTestNode,
  cases: readonly DesktopRunCase[],
): { on: boolean; cases: DesktopRunCase[] } {
  const keys = new Set(cases.map(desktopRunCaseKey));
  const own = new Set([...node.cases.map(desktopRunCaseKey), ...node.cases.map(everyProjectKey)]);
  if (isWatchedNode(node, keys)) return { on: false, cases: cases.filter((c) => !own.has(desktopRunCaseKey(c))) };
  const everywhere = node.cases.some((c) => c.project === null);
  const bases = new Set(node.cases.map(everyProjectKey));
  const kept = everywhere ? cases.filter((c) => !bases.has(everyProjectKey(c))) : [...cases];
  const left = new Set(kept.map(desktopRunCaseKey));
  return { on: true, cases: [...kept, ...node.cases.filter((c) => !left.has(desktopRunCaseKey(c)))] };
}

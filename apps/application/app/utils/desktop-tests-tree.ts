/**
 * The Runs window's Tests panel: a linked folder's tests as a tree (spec, `describe` blocks, test, and a test's
 * projects when it runs in several), filtered by the test lists' search (`#shared/test-search`), by the last result
 * of each test in the runs the desktop app's hub holds, and by what the team instance's results say of it. Each node names the cases a run of it takes
 * (`DesktopRunCase`): the node in every project, or in each project the panel shows of it alone when the filters
 * leave out some of its tests' projects. Watch mode keeps each case by its key.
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

export interface DesktopTestNode {
  key: string;
  kind: 'file' | 'describe' | 'test' | 'project';
  label: string;
  /** From 1; null for a spec. */
  line: number | null;
  /** What a run of the node takes, and watch mode keeps (`desktopRunCaseKey`): one case, or one per project shown. */
  cases: DesktopRunCase[];
  /** The tests under it, a test counting once. */
  tests: number;
  /** The worst last result under it: failed, then passed, then skipped; null when none ran here. */
  result: DesktopTestResult | null;
  /** The worst the team instance says of the tests under it: failed, then flaky; null when it says neither. */
  team: DesktopTeamResult | null;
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

/**
 * The last result of each test in the runs the hub holds, by project, spec and title path, the latest attempt to end
 * winning. An attempt names its spec from the run's folder, which can sit above the config's, so each tail of its path
 * is a key, by its whole title path; one that names none is kept by each tail of its title path, which names the test
 * from its spec or its root.
 */
export function desktopLastResults(runs: Record<string, RunAttempts>): Map<string, DesktopTestResult> {
  const latest = new Map<string, { at: number; result: DesktopTestResult }>();
  const keep = (key: string, at: number, result: DesktopTestResult) => {
    const kept = latest.get(key);
    if (!kept || kept.at <= at) latest.set(key, { at, result });
  };
  for (const run of Object.values(runs)) {
    for (const attempt of run.attempts) {
      const result = attemptResult(attempt);
      if (!result || attempt.ended === null) continue;
      const at = run.started + attempt.ended;
      const titles = attempt.title.split(TITLE_JOINER);
      if (attempt.file) {
        for (const file of fileTails(attempt.file)) keep(resultKey(attempt.project, file, titles), at, result);
        continue;
      }
      for (let i = 0; i < titles.length; i++) keep(resultKey(attempt.project, '', titles.slice(i)), at, result);
    }
  }
  return new Map([...latest].map(([key, { result }]) => [key, result]));
}

/** The last result of a listed test in a project here; null when it did not run. */
export function desktopTestResult(
  results: ReadonlyMap<string, DesktopTestResult>,
  test: DesktopListedTest,
  project: string,
): DesktopTestResult | null {
  const titles = [...test.suites.map((s) => s.title), test.title];
  return results.get(resultKey(project, test.file, titles)) ?? results.get(resultKey(project, '', titles)) ?? null;
}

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

/**
 * The tree of the tests a project of the listing keeps: those `matches` takes in a project whose last result `shown`
 * takes. Specs in path order, the rest in their order in the spec.
 */
export function desktopTestsTree(
  tests: readonly DesktopListedTest[],
  options: {
    matches?: (subject: TestSearchSubject) => boolean;
    shown?: DesktopTestsShown;
    results?: ReadonlyMap<string, DesktopTestResult>;
    /** What the team instance says of a test (`desktopTeamResults`). */
    team?: (test: DesktopListedTest) => DesktopTeamResult | null;
  } = {},
): DesktopTestNode[] {
  const { matches = () => true, shown = 'all', results = new Map(), team: teamOf = () => null } = options;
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
      file = {
        key: fileKey!,
        kind: 'file',
        label: test.file,
        line: null,
        cases: [],
        tests: 0,
        result: null,
        team: null,
        children: [],
      };
      files.set(test.file, file);
    }
    const path: DesktopTestNode[] = [file];
    let parent = file;
    test.suites.forEach((suite, i) => {
      const key = blockKeys[i]!;
      let block = blocks.get(key);
      if (!block) {
        block = {
          key,
          kind: 'describe',
          label: suite.title,
          line: suite.line,
          cases: [],
          tests: 0,
          result: null,
          team: null,
          children: [],
        };
        blocks.set(key, block);
        parent.children.push(block);
      }
      path.push(block);
      parent = block;
    });
    const titles = [...test.suites.map((s) => s.title), test.title];
    const projectResults = projects.map((project) => desktopTestResult(results, test, project));
    const result = projectResults.reduce<DesktopTestResult | null>(worst, null);
    const node: DesktopTestNode = {
      key: `test\x1f${test.file}\x1f${test.line}\x1f${titles.join('\x1f')}`,
      kind: 'test',
      label: test.title,
      line: test.line,
      cases: nodeCases({ file: test.file, line: test.line, titles }, new Set(projects), new Set(listed)),
      tests: 1,
      result,
      team,
      children:
        test.projects.length > 1
          ? projects.map((project, i) => ({
              key: `project\x1f${test.file}\x1f${test.line}\x1f${titles.join('\x1f')}\x1d${project}`,
              kind: 'project' as const,
              label: project,
              line: test.line,
              cases: [{ file: test.file, line: test.line, titles, project }],
              tests: 1,
              result: projectResults[i] ?? null,
              team,
              children: [],
            }))
          : [],
    };
    parent.children.push(node);
    for (const container of path) {
      container.tests += 1;
      container.result = worst(container.result, result);
      container.team = worstTeam(container.team, team);
      const sets = above(container, test.file);
      for (const project of projects) sets.shown.add(project);
    }
  }
  for (const [node, sets] of projectsOf) {
    node.cases = nodeCases({ file: sets.file, line: node.line, titles: null }, sets.shown, runsIn.get(node.key)!);
  }
  return [...files.values()].sort((a, b) => a.label.localeCompare(b.label));
}

/** A node shown in the panel's list, with its depth. */
export interface DesktopTestRow {
  node: DesktopTestNode;
  depth: number;
  open: boolean;
}

/** The rows the panel shows: every node under an open one; every node when `all` holds. */
export function desktopTestRows(
  nodes: readonly DesktopTestNode[],
  open: ReadonlySet<string>,
  all = false,
): DesktopTestRow[] {
  const rows: DesktopTestRow[] = [];
  const walk = (list: readonly DesktopTestNode[], depth: number) => {
    for (const node of list) {
      const isOpen = all || open.has(node.key);
      rows.push({ node, depth, open: isOpen });
      if (isOpen) walk(node.children, depth + 1);
    }
  };
  walk(nodes, 0);
  return rows;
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

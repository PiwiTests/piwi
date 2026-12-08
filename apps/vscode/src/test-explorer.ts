/**
 * The Testing view's Piwi tests (`piwi.testExplorer`): the tree the service builds (`piwi/testItems`), from the tests
 * Playwright lists for each config and the specs as they stand, each test with its latest result, published as a test
 * run whenever the latest run changes, and the tree a listing changes as the service pushes it
 * (`piwi/testItemsChanged`);
 * a run in progress followed as a test run of its own, whose output says what each worker runs and where it stops; and
 * two run profiles, **Run with Piwi** and **Verify ×3 with Piwi**, that run tests as every other run of the extension
 * does, through the command the service builds.
 */
import * as vscode from 'vscode';
import type { LanguageClient } from 'vscode-languageclient/node';
import {
  COVERAGE_FILES_REQUEST,
  REFRESH_REQUEST,
  TEST_ITEMS_REQUEST,
  TEST_RUNS_REQUEST,
  type CoverageFilesParams,
  type CoverageFilesResult,
  type CoverageResult,
  type LiveRun,
  type LiveTestStatus,
  type RunCommand,
  type RunEnded,
  type RunSession,
  type RunTest,
  type RunTestEvent,
  type RunStatusResult,
  type RunTestsArgs,
  type TestItemsParams,
  type TestItemsResult,
  type TestRunsParams,
  type TestTreeNode,
} from '@piwitests/editor/protocol';
import { attemptOutcome, combinedOutcome, sessionLines, testsBegun } from './run-control';
import {
  RUNNABLE_TAG,
  SPEC_FILE,
  VERIFY_REPEAT,
  liveRunName,
  resultsKey,
  resultsRunName,
  testCoverageOf,
  testItemTags,
  testOutcome,
  testTree,
  treeHoldsSpec,
  unfollowedOutcome,
  withSpec,
  type TestNode,
  type TestOutcome,
  type TreeTest,
} from './glue';

/** How long after a run's command ended the test run that started it waits for Piwi to follow the run. */
const RUN_FOLLOW_WAIT_MS = 15_000;
/** Pause after an edit of a spec before its tests are read again. */
const SPEC_EDIT_MS = 300;
/** The type of a test run's task (`taskDefinitions` in `package.json`), told apart by its ref. */
const RUN_TASK_TYPE = 'piwi';

/** The tag of every item a run takes: the profiles run only those (`TestRunProfile.tag`). */
const RUNNABLE = new vscode.TestTag(RUNNABLE_TAG);

/** A file with no coverage, for a coverage view entry whose answer is no longer held. */
const EMPTY_COVERAGE: CoverageResult = {
  uri: '',
  state: 'none',
  executed: [],
  notRun: [],
  changed: [],
  tests: 0,
  executedLines: 0,
  executableLines: null,
  blob: null,
  label: null,
};

/** A command a run profile started: its config, its ref, and how far it got. */
interface ProfilePart {
  root: string;
  /** The ref of its command, once the command started. */
  ref: string | null;
  /** The run in progress Piwi follows for it, once it started. */
  liveRunId: number | null;
  /** Its exit code once its task ended; undefined until then. */
  exitCode: number | null | undefined;
  /** Whether the run it started was read once it ended, or no run was followed for it in time. */
  settled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

/** A run of a run profile: its test run, until each of its commands ended and its run was read. */
interface ProfileRun {
  run: vscode.TestRun;
  /** The tests it runs, and the result each was last shown with. */
  tests: Map<vscode.TestItem, TreeTest>;
  shown: Set<vscode.TestItem>;
  /** Each test's last attempt in each Playwright project, as its workers ended them (`piwi/runTest`). */
  attempts: Map<vscode.TestItem, Map<string, TestOutcome>>;
  parts: ProfilePart[];
  /** While its commands are being started: it does not end before the last one started. */
  starting: boolean;
  /** A run of the Coverage profile: before it ends, the coverage of what its tests reach shows in the coverage view. */
  coverage: boolean;
  /** Its test run ended: once, by its last command or by Stop while its coverage was read. */
  ended: boolean;
  /** Stop was asked. */
  cancelled: () => boolean;
}

/** The run in progress of a Playwright config, as its own test run, or as the one of the profile that started it. */
interface Followed {
  runId: number;
  run: vscode.TestRun;
  profile: ProfileRun | null;
  /** The last result of each test the run began or ended, by its id. */
  results: Map<number, LiveTestStatus>;
  /** What the instance said of each test that may be stuck while it runs (`LiveTest.stuck`), by its id. */
  stuck: Map<number, string>;
  /** The stuck words each item was told in the run's output, once each. */
  toldStuck: Map<vscode.TestItem, string>;
  /** The state each item was last shown in. */
  shown: Map<vscode.TestItem, string>;
  /** The editor's own run: its tests show as running; another run's show their results alone. */
  own: boolean;
  /** The ref the run carries, when the editor started it: its run sessions write in this test run's output. */
  ref: string | null;
}

/** A result the Testing view shows: a test's outcome, or an error a run gave a test it has no result of. */
type Shown = TestOutcome | { state: 'errored'; message: string };

/** What the integration suite reads of the Testing view: each test, where it is, and the result last shown for it. */
export interface ShownTest {
  label: string;
  uri: string;
  line: number | null;
  result: Shown | null;
}

export class TestExplorer implements vscode.Disposable {
  private readonly controller = vscode.tests.createTestController('piwi', 'Piwi');
  private readonly disposables: vscode.Disposable[] = [];
  /** The service's last answer, which a spec's own answer replaces in place. */
  private answer: TestItemsResult = { contexts: [] };
  /** The test each worker of a run began last, by ref and worker, which its `test-end` ends. */
  private readonly begun = new Map<string, RunTest>();
  /** Each test's item and what the service says of it, and the items of each test the catalog knows, by its id. */
  private readonly testOf = new Map<vscode.TestItem, TreeTest>();
  private byCase = new Map<number, vscode.TestItem[]>();
  /** Each test's item, by Playwright's id of the test in each of its projects. */
  private byPlaywright = new Map<string, vscode.TestItem>();
  /** The result each test was last shown with. */
  private readonly results = new Map<string, Shown>();
  private runs: RunStatusResult | null = null;
  /** What the published results stand for (`resultsKey`); null before the first. */
  private published: string | null = null;
  private readonly profiles = new Set<ProfileRun>();
  /** The Coverage profile runs whose coverage is being read, after their last command. */
  private readonly reading = new Set<ProfileRun>();
  /** The `piwi/coverageFiles` answer each file of the coverage view stands for. */
  private readonly coverageOf = new WeakMap<vscode.FileCoverage, CoverageResult>();
  /** The exit codes of commands that ended while a profile run was starting them, by ref, until it takes them. */
  private readonly endedEarly = new Map<string, number | null>();
  private readonly followed = new Map<string, Followed>();
  /** The last session of each run of this window that has not ended, by ref, which `sessionChanged` compares with. */
  private readonly sessions = new Map<string, RunSession>();
  private chain: Promise<void> = Promise.resolve();
  private queued: Promise<void> | null = null;
  private readonly edits = new Map<string, ReturnType<typeof setTimeout>>();
  private disposed = false;

  constructor(
    private readonly lc: LanguageClient,
    private readonly runTests: (args: RunTestsArgs) => Promise<RunCommand | null>,
    private readonly untilRunEnds: (ref: string) => Promise<void>,
  ) {
    // Refresh lists each config again (`piwi/refresh`), then reads the tree, which the listings push as they end.
    this.controller.refreshHandler = () =>
      this.lc
        .sendRequest(REFRESH_REQUEST)
        .catch(() => null)
        .then(() => this.read())
        .then(() => this.publish());
    this.controller.createRunProfile(
      'Run with Piwi',
      vscode.TestRunProfileKind.Run,
      (request, token) => this.runProfile(request, token),
      undefined,
      RUNNABLE,
    );
    // Debug with Piwi: headed, each failure held at its line, Piwi's run control rather than a debug session.
    this.controller.createRunProfile(
      'Debug with Piwi',
      vscode.TestRunProfileKind.Debug,
      (request, token) => this.runProfile(request, token, undefined, true),
      undefined,
      RUNNABLE,
    );
    // Coverage with Piwi: the run, then the coverage Piwi holds of the files its tests reach, in the coverage view.
    const coverage = this.controller.createRunProfile(
      'Run with Piwi',
      vscode.TestRunProfileKind.Coverage,
      (request, token) => this.runProfile(request, token, undefined, false, true),
      undefined,
      RUNNABLE,
    );
    coverage.loadDetailedCoverage = (_run, file) =>
      Promise.resolve(
        testCoverageOf(this.coverageOf.get(file) ?? EMPTY_COVERAGE).spans.map(
          (s) => new vscode.StatementCoverage(s.executed, new vscode.Range(s.start, 0, s.end, Number.MAX_SAFE_INTEGER)),
        ),
      );
    this.controller.createRunProfile(
      `Verify ×${VERIFY_REPEAT} with Piwi`,
      vscode.TestRunProfileKind.Run,
      (request, token) => this.runProfile(request, token, VERIFY_REPEAT),
      false,
      RUNNABLE,
    );
    this.disposables.push(
      this.controller,
      // A spec's tests follow its edits, 300 ms after the last; a spec opened that the tree lacks joins it.
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (!e.contentChanges.length || !isSpec(e.document)) return;
        const uri = e.document.uri.toString();
        clearTimeout(this.edits.get(uri));
        this.edits.set(
          uri,
          setTimeout(() => {
            this.edits.delete(uri);
            void this.readSpec(uri);
          }, SPEC_EDIT_MS),
        );
      }),
      vscode.workspace.onDidOpenTextDocument((d) => {
        if (isSpec(d) && !this.holds(d.uri.toString())) void this.readSpec(d.uri.toString());
      }),
      { dispose: () => this.edits.forEach((t) => clearTimeout(t)) },
    );
  }

  /**
   * The runs the status bar shows changed. A run in progress is followed as a test run, which shows its results as it
   * goes and once it was read; any other change publishes the latest results again. `full` reads the tests again
   * whatever changed: the connection did.
   */
  runsChanged(runs: RunStatusResult | null, full = false): void {
    this.runs = runs;
    const ended: Followed[] = [];
    const roots = new Set((runs?.contexts ?? []).map((c) => c.root));
    for (const [root, followed] of this.followed) {
      if (!roots.has(root)) {
        this.followed.delete(root);
        ended.push(followed);
      }
    }
    for (const c of runs?.contexts ?? []) {
      let followed = this.followed.get(c.root);
      if (followed && followed.runId !== c.live?.runId) {
        this.followed.delete(c.root);
        ended.push(followed);
        followed = undefined;
      }
      if (!c.live) continue;
      followed ??= this.follow(c.root, c.live);
      followed.stuck.clear();
      for (const t of c.liveTests ?? []) {
        followed.results.set(t.testCaseId, t.status);
        if (t.stuck) followed.stuck.set(t.testCaseId, t.stuck);
      }
      this.progress(followed);
    }
    if (!ended.length && !full && resultsKey(runs) === this.published) return;
    void this.read().then(() => {
      for (const followed of ended) this.settle(followed);
      // The results the runs followed brought are shown in their test runs: the published ones stand for them too.
      if (ended.length && !full) this.published = resultsKey(this.runs);
      else this.publish();
    });
  }

  /**
   * The service pushed the whole tree, which a listing changed (`piwi/testItemsChanged`): drawn in turn with the reads,
   * the results published again when it made an item anew.
   */
  itemsChanged(answer: TestItemsResult): void {
    this.chain = this.chain
      .then(() => {
        if (this.draw(asEditorUris(answer))) this.publish();
      })
      .catch(drawFailed);
  }

  /** A test run's task ended, with its exit code: the profile run that started it settles once its run is read. */
  taskEnded(ref: string, exitCode: number | null): void {
    const known = [...this.profiles].some((profile) => profile.parts.some((p) => p.ref === ref));
    // A command that ended before its profile run heard its ref: the profile run takes the end with the ref.
    if (!known && [...this.profiles].some((profile) => profile.starting)) this.endedEarly.set(ref, exitCode);
    for (const profile of this.profiles) {
      const part = profile.parts.find((p) => p.ref === ref);
      if (!part || part.exitCode !== undefined) continue;
      part.exitCode = exitCode;
      if (part.settled) this.finishProfile(profile);
      else if (part.liveRunId === null) {
        // A run that never reached the instance, or one the stream did not announce: settled by its exit code.
        part.timer = setTimeout(() => {
          part.timer = null;
          if (part.liveRunId !== null) return;
          part.settled = true;
          this.finishProfile(profile);
        }, RUN_FOLLOW_WAIT_MS);
      }
    }
  }

  /**
   * A run the editor started ended (`piwi/runEnded`). One the profile run that started it never followed (it ended
   * before the service saw it run) settles from the tests as read once it ended, not from its command's exit code.
   */
  runEnded(ended: RunEnded): void {
    if (!ended.ref) return;
    for (const profile of this.profiles) {
      const part = profile.parts.find((p) => p.ref === ended.ref && p.liveRunId === null && !p.settled);
      if (!part) continue;
      part.liveRunId = ended.runId;
      if (part.timer) clearTimeout(part.timer);
      part.timer = null;
      void this.read().then(() => {
        for (const [item, picked] of profile.tests) {
          if (picked.root !== part.root || profile.shown.has(item)) continue;
          const test = this.testOf.get(item);
          const outcome = test ? testOutcome(test.status, test.failure) : null;
          if (!outcome || outcome.state === 'started') continue;
          this.show(profile.run, item, outcome);
          profile.shown.add(item);
        }
        part.settled = true;
        this.finishProfile(profile);
      });
      return;
    }
  }

  /** The tests the Testing view lists, with the result last shown for each. */
  shown(): ShownTest[] {
    return [...this.testOf].map(([item, test]) => ({
      label: item.label,
      uri: test.uri,
      line: item.range?.start.line ?? null,
      result: this.results.get(item.id) ?? null,
    }));
  }

  dispose(): void {
    this.disposed = true;
    for (const followed of this.followed.values()) if (!followed.profile) followed.run.end();
    for (const profile of this.profiles) {
      for (const part of profile.parts) if (part.timer) clearTimeout(part.timer);
      this.endProfile(profile);
    }
    for (const profile of this.reading) this.endProfile(profile);
    this.followed.clear();
    this.profiles.clear();
    for (const d of this.disposables) d.dispose();
  }

  /** Read every test again: the catalog's specs and the open ones. One read at a time; those asked meanwhile join one. */
  private read(): Promise<void> {
    if (this.queued) return this.queued;
    const next = this.chain
      .then(async () => {
        this.queued = null;
        const uris = vscode.workspace.textDocuments.filter(isSpec).map((d) => d.uri.toString());
        const answer = await this.ask({ uris });
        if (answer) this.draw(answer);
      })
      .catch(drawFailed);
    this.queued = next;
    this.chain = next;
    return next;
  }

  /** Read one spec's tests again, as it stands, in turn with the other reads. */
  private readSpec(uri: string): Promise<void> {
    const next = this.chain
      .then(async () => {
        const answer = await this.ask({ uris: [uri], catalog: false });
        if (!answer) return;
        // Items made anew (the tree gained a config's level, say) have no result until they are published.
        if (this.draw(withSpec(this.answer, uri, answer))) this.publish();
      })
      .catch(drawFailed);
    this.chain = next;
    return next;
  }

  private ask(params: TestItemsParams): Promise<TestItemsResult | null> {
    if (this.disposed) return Promise.resolve(null);
    return this.lc.sendRequest<TestItemsResult>(TEST_ITEMS_REQUEST, params).then(asEditorUris, () => null);
  }

  /** Whether the tree holds a spec. */
  private holds(uri: string): boolean {
    return treeHoldsSpec(this.answer, uri);
  }

  /**
   * Make the tree the answer's, keeping the items that stay, with their results; whether it made an item anew for a
   * test with a result to show.
   */
  private draw(answer: TestItemsResult): boolean {
    if (this.disposed) return false;
    this.answer = answer;
    this.testOf.clear();
    this.byCase = new Map();
    this.byPlaywright = new Map();
    const made = { result: false };
    this.sync(this.controller.items, testTree(answer), made);
    return made.result;
  }

  private sync(collection: vscode.TestItemCollection, nodes: readonly TestNode[], made: { result: boolean }): void {
    const items = nodes.map((node) => {
      const uri = node.uri ? vscode.Uri.parse(node.uri) : undefined;
      let item = collection.get(node.id);
      if (!item || item.uri?.toString() !== uri?.toString()) {
        item = this.controller.createTestItem(node.id, node.label, uri);
        if (node.test && testOutcome(node.test.status, node.test.failure)) made.result = true;
      }
      item.label = node.label;
      item.sortText = node.sortText;
      item.tags = [
        ...testItemTags(node.test).map((tag) => new vscode.TestTag(tag)),
        ...(node.runnable ? [RUNNABLE] : []),
      ];
      item.error = node.error ?? undefined;
      // To the end of the call's last line, so the cursor anywhere in the test is in it.
      item.range = node.range ? new vscode.Range(node.range.start, 0, node.range.end, 10_000) : undefined;
      if (node.test) {
        this.testOf.set(item, node.test);
        if (node.test.testCaseId !== null) {
          this.byCase.set(node.test.testCaseId, [...(this.byCase.get(node.test.testCaseId) ?? []), item]);
        }
        for (const p of node.test.playwright) this.byPlaywright.set(p.id, item);
      }
      this.sync(item.children, node.children, made);
      return item;
    });
    collection.replace(items);
  }

  /** Publish each test's latest result, with its own duration, as one test run named after the run it comes from. */
  private publish(): void {
    if (this.disposed) return;
    this.published = resultsKey(this.runs);
    const run = this.controller.createTestRun(new vscode.TestRunRequest(), resultsRunName(this.runs), false);
    for (const [item, test] of this.testOf) {
      const outcome = testOutcome(test.status, test.failure);
      // A test the run in progress runs shows in that run's own test run.
      if (outcome && outcome.state !== 'started') this.show(run, item, outcome, test.resultDurationMs ?? undefined);
    }
    run.end();
  }

  /** Show a test's outcome in a test run, with the duration of the result it stands for when known (ms). */
  private show(run: vscode.TestRun, item: vscode.TestItem, outcome: TestOutcome, duration?: number): void {
    this.results.set(item.id, outcome);
    switch (outcome.state) {
      case 'passed':
        return run.passed(item, duration);
      case 'skipped':
        return run.skipped(item);
      case 'started':
        return run.started(item);
      case 'failed': {
        const message = new vscode.TestMessage(outcome.message);
        if (item.uri && outcome.line !== null) {
          message.location = new vscode.Location(item.uri, new vscode.Position(outcome.line, 0));
        }
        return run.failed(item, message, duration);
      }
    }
  }

  /**
   * Follow a config's run in progress: in the test run of the profile run that started it, when it is the editor's
   * own and one of a profile run's commands waits for its run there; else in a test run of its own.
   */
  private follow(root: string, live: LiveRun): Followed {
    let profile: ProfileRun | null = null;
    if (live.own) {
      for (const p of this.profiles) {
        // The command's own run, by its ref; by the config when the service no longer keeps the command.
        const part = p.parts.find(
          (x) => x.liveRunId === null && !x.settled && (live.ref ? x.ref === live.ref : x.root === root),
        );
        if (!part) continue;
        part.liveRunId = live.runId;
        if (part.timer) clearTimeout(part.timer);
        part.timer = null;
        profile = p;
        break;
      }
    }
    const run = profile?.run ?? this.controller.createTestRun(new vscode.TestRunRequest(), liveRunName(live), false);
    const followed: Followed = {
      runId: live.runId,
      run,
      profile,
      results: new Map(),
      stuck: new Map(),
      toldStuck: new Map(),
      shown: new Map(),
      own: live.own,
      ref: live.ref ?? null,
    };
    this.followed.set(root, followed);
    return followed;
  }

  /**
   * A run of this window changed (`piwi/runSessionChanged`): what it brings is written in the output of the test run
   * that follows it (`sessionLines`), at the test it is of and, for a stop, where it stands. A run no test run follows
   * writes nothing.
   */
  sessionChanged(session: RunSession): void {
    if (this.disposed) return;
    const run = this.runOfRef(session.ref);
    // Kept only once a test run follows the run: what it brought before is written then, as it stands.
    const before = run ? this.sessions.get(session.ref) : undefined;
    if (session.ended || !run) this.sessions.delete(session.ref);
    else this.sessions.set(session.ref, session);
    if (!run) return;
    // A profile run's tests show running as their workers begin them, an instance or not.
    const profile = [...this.profiles].find((p) => p.run === run);
    for (const begun of profile ? testsBegun(before, session) : []) {
      const item = this.itemOf(begun);
      // A test shown from its workers' events runs again on a retry, or in another project.
      if (item && profile!.tests.has(item) && (!profile!.shown.has(item) || profile!.attempts.has(item))) {
        run.started(item);
      }
    }
    for (const line of sessionLines(before, session)) {
      const at = line.at
        ? new vscode.Location(vscode.Uri.parse(line.at.uri), new vscode.Position(line.at.line, 0))
        : undefined;
      run.appendOutput(`${line.text}\r\n`, at, line.test ? this.itemAt(line.test.uri, line.test.line) : undefined);
    }
  }

  /**
   * A worker of a run began or ended a test (`piwi/runTest`): a profile run shows each attempt's result as it ends, from
   * the run's own events, whether an instance follows the run or not (`attemptOutcome`). A test the run of an instance
   * shows later takes that result instead.
   */
  testEvent(event: RunTestEvent): void {
    if (this.disposed) return;
    const key = `${event.ref}\n${event.worker}`;
    if (event.type === 'test-begin') {
      if (event.test) this.begun.set(key, event.test);
      return;
    }
    const test = event.test ?? this.begun.get(key);
    this.begun.delete(key);
    const profile = [...this.profiles].find((p) => p.parts.some((part) => part.ref === event.ref));
    if (!test || !profile) return;
    const item = this.itemOf(test);
    const outcome = attemptOutcome(event.status, test, event.ok);
    if (!item || !outcome || !profile.tests.has(item)) return;
    // Each project's last attempt counts: the test fails when one of them failed (`combinedOutcome`).
    const projects = profile.attempts.get(item) ?? profile.attempts.set(item, new Map()).get(item)!;
    projects.set(test.project, outcome);
    this.show(profile.run, item, combinedOutcome([...projects.values()]));
    // A test that runs in several projects shows each project's result on its node too.
    const project = item.children.get(`${item.id}\x1d${test.project}`);
    if (project) this.show(profile.run, project, outcome);
    profile.shown.add(item);
  }

  /** The service stopped: its runs' sessions ended with it, and a rerun of a ref starts anew. */
  sessionsCleared(): void {
    this.sessions.clear();
    this.begun.clear();
  }

  /** The test run that follows the run of `ref`: a profile run's command, else a run in progress followed. */
  private runOfRef(ref: string): vscode.TestRun | null {
    for (const profile of this.profiles) if (profile.parts.some((p) => p.ref === ref)) return profile.run;
    for (const followed of this.followed.values()) if (followed.ref === ref) return followed.run;
    return null;
  }

  /**
   * The item of a test a run's worker runs: by Playwright's id, which the listing gives; else the test whose call holds
   * its line.
   */
  private itemOf(test: Pick<RunTest, 'id' | 'uri' | 'line'>): vscode.TestItem | undefined {
    return this.byPlaywright.get(test.id) ?? this.itemAt(test.uri, test.line);
  }

  /** The test whose `test(…)` call holds the 0-based `line` of the spec at `uri`. */
  private itemAt(uri: string, line: number): vscode.TestItem | undefined {
    const spec = vscode.Uri.parse(uri).toString();
    for (const item of this.testOf.keys()) {
      if (item.uri?.toString() === spec && item.range?.contains(new vscode.Position(line, 0))) return item;
    }
    return undefined;
  }

  /** Show the results a run in progress brought since the last time. */
  private progress(followed: Followed): void {
    for (const [id, status] of followed.results) {
      for (const item of this.byCase.get(id) ?? []) {
        if (followed.profile && !followed.profile.tests.has(item)) continue;
        // Another run's test (a CI run's, a teammate's) is not shown running here: only its result.
        if (!followed.own && status === 'running') continue;
        if (followed.shown.get(item) === status) continue;
        followed.shown.set(item, status);
        const outcome =
          status === 'failed'
            ? { state: 'failed' as const, message: `Failed in run #${followed.runId}.`, line: null }
            : testOutcome(status, null);
        if (outcome) this.show(followed.run, item, outcome);
      }
    }
    // A test of the editor's own run that may be stuck says so in the run's output, at its line, once.
    if (!followed.own) return;
    // A test no longer stuck may be told again, once its next attempt is.
    for (const item of followed.toldStuck.keys()) {
      if (!followed.stuck.has(this.testOf.get(item)?.testCaseId ?? -1)) followed.toldStuck.delete(item);
    }
    for (const [id, words] of followed.stuck) {
      for (const item of this.byCase.get(id) ?? []) {
        if (followed.profile && !followed.profile.tests.has(item)) continue;
        if (followed.toldStuck.get(item) === words) continue;
        followed.toldStuck.set(item, words);
        const at = item.uri && item.range ? new vscode.Location(item.uri, item.range.start) : undefined;
        followed.run.appendOutput(`${item.label}: ${words}, in run #${followed.runId}\r\n`, at, item);
      }
    }
  }

  /**
   * A run followed ended and the tests were read again: each test it ran shows its result in that run, a failure with
   * why and where from the latest run, and its test run ends, or, for a profile run's, settles that command.
   */
  private settle(followed: Followed): void {
    for (const [id, status] of followed.results) {
      for (const item of this.byCase.get(id) ?? []) {
        if (followed.profile && !followed.profile.tests.has(item)) continue;
        const test = this.testOf.get(item);
        const read = status === 'failed' && test?.status === 'failed' ? test.failure : null;
        // A test still running when the run ended has no result of it.
        const outcome = status === 'running' ? null : testOutcome(status, read);
        if (!outcome) continue;
        this.show(followed.run, item, outcome);
        followed.profile?.shown.add(item);
      }
    }
    if (!followed.profile) {
      followed.run.end();
      return;
    }
    for (const part of followed.profile.parts) if (part.liveRunId === followed.runId) part.settled = true;
    this.finishProfile(followed.profile);
  }

  /** End a profile run once each of its commands ended and settled, with a result for every test (`unfollowedOutcome`). */
  private finishProfile(profile: ProfileRun): void {
    if (!this.profiles.has(profile) || profile.starting) return;
    if (!profile.parts.every((p) => p.settled && p.exitCode !== undefined)) return;
    this.profiles.delete(profile);
    const outcome = unfollowedOutcome(profile.parts.map((p) => p.exitCode ?? null));
    for (const item of profile.tests.keys()) {
      if (profile.shown.has(item)) continue;
      if (outcome.state === 'passed') this.show(profile.run, item, outcome);
      else {
        this.results.set(item.id, outcome);
        profile.run.errored(item, new vscode.TestMessage(outcome.message));
      }
    }
    if (!profile.coverage) {
      this.endProfile(profile);
      return;
    }
    this.reading.add(profile);
    void this.showCoverage(profile).finally(() => {
      this.reading.delete(profile);
      this.endProfile(profile);
    });
  }

  /** End a profile run's test run, once. */
  private endProfile(profile: ProfileRun): void {
    if (profile.ended) return;
    profile.ended = true;
    profile.run.end();
  }

  /**
   * The coverage Piwi holds of the files a Coverage profile run's tests reach, per Playwright config, as those tests
   * recorded it, in its test run; a test the instance does not know yet is said to have none.
   */
  private async showCoverage(profile: ProfileRun): Promise<void> {
    const byRoot = new Map<string, number[]>();
    let unknown = 0;
    for (const test of profile.tests.values()) {
      if (test.testCaseId === null) unknown++;
      else byRoot.set(test.root, [...(byRoot.get(test.root) ?? []), test.testCaseId]);
    }
    if (unknown) {
      profile.run.appendOutput(
        `Piwi: no coverage of ${unknown === 1 ? '1 test' : `${unknown} tests`} the instance does not know yet.\r\n`,
      );
    }
    for (const [root, testIds] of byRoot) {
      if (profile.cancelled()) return;
      const params: CoverageFilesParams = { root, testIds };
      const answer = await this.lc.sendRequest<CoverageFilesResult>(COVERAGE_FILES_REQUEST, params).catch(() => null);
      if (profile.ended) return;
      for (const result of answer?.files ?? []) {
        const { count } = testCoverageOf(result);
        const file = new vscode.FileCoverage(
          vscode.Uri.parse(result.uri),
          new vscode.TestCoverageCount(count.covered, count.total),
        );
        this.coverageOf.set(file, result);
        profile.run.addCoverage(file);
      }
      if (answer?.truncated) profile.run.appendOutput(`Piwi: the coverage view shows the first files of ${root}.\r\n`);
    }
  }

  /**
   * Run the nodes a request names, each by the narrowest filter Playwright takes for it, as the service builds the runs
   * (`piwi/testRuns`), one command per config and set of projects, as every test run of the extension (the
   * breakpoints included): its test run shows their tests queued, then the run Piwi follows for each command. Each
   * command starts once the one before it ended.
   */
  private async runProfile(
    request: vscode.TestRunRequest,
    token: vscode.CancellationToken,
    repeat?: number,
    debug = false,
    coverage = false,
  ) {
    const runnable = (item: vscode.TestItem) => item.tags.some((t) => t.id === RUNNABLE_TAG);
    const excluded = new Set(request.exclude ?? []);
    const picked = new Map<vscode.TestItem, TreeTest>();
    const visit = (item: vscode.TestItem) => {
      if (excluded.has(item) || !runnable(item)) return;
      const test = this.testOf.get(item);
      const parent = item.parent ? this.testOf.get(item.parent) : undefined;
      if (test) picked.set(item, test);
      // A project's node: its test shows the result.
      else if (parent && item.parent) picked.set(item.parent, parent);
      else item.children.forEach(visit);
    };
    const roots: vscode.TestItem[] = [];
    if (request.include) roots.push(...request.include);
    else this.controller.items.forEach((item) => roots.push(item));
    roots.forEach(visit);
    const run = this.controller.createTestRun(request, repeat ? `Piwi: verify ×${repeat}` : 'Piwi', false);
    if (!picked.size) {
      run.end();
      return;
    }
    for (const item of picked.keys()) run.enqueued(item);
    const profile: ProfileRun = {
      run,
      tests: picked,
      shown: new Set(),
      attempts: new Map(),
      parts: [],
      starting: true,
      coverage,
      ended: false,
      cancelled: () => token.isCancellationRequested,
    };
    // Followed from the start: a command's run, or its end, may come while the next command starts.
    this.profiles.add(profile);
    token.onCancellationRequested(() => this.cancelProfile(profile));
    const params: TestRunsParams = {
      nodes: roots.filter(runnable).map((item) => item.id),
      exclude: [...excluded].map((item) => item.id),
      ...(repeat ? { repeat } : {}),
      ...(debug ? { debug: true } : {}),
    };
    const runs = await this.lc.sendRequest<RunTestsArgs[]>(TEST_RUNS_REQUEST, params).catch(() => null);
    if (!runs?.length) {
      const message = runs
        ? 'None of these tests can run from this checkout: read the tests again, or run them from their spec.'
        : 'Piwi could not build the commands that run these tests.';
      for (const item of picked.keys()) {
        this.results.set(item.id, { state: 'errored', message });
        run.errored(item, new vscode.TestMessage(message));
      }
      this.profiles.delete(profile);
      this.endProfile(profile);
      return;
    }
    // One command after another: commands in one folder share its output folder and its web server.
    const cancelled = new Promise<void>((resolve) => token.onCancellationRequested(() => resolve()));
    for (const [index, args] of runs.entries()) {
      if (token.isCancellationRequested) break;
      const part: ProfilePart = {
        root: args.root!,
        ref: null,
        liveRunId: null,
        exitCode: undefined,
        settled: false,
        timer: null,
      };
      profile.parts.push(part);
      const command = await this.runTests(args).catch(() => null);
      if (command?.ref) {
        part.ref = command.ref;
        // Started as the run was cancelled: it stops too.
        if (token.isCancellationRequested) this.terminate([command.ref]);
        if (this.endedEarly.has(command.ref)) {
          const exitCode = this.endedEarly.get(command.ref)!;
          this.endedEarly.delete(command.ref);
          this.taskEnded(command.ref, exitCode);
        }
        if (index < runs.length - 1) await Promise.race([this.untilRunEnds(command.ref), cancelled]);
        continue;
      }
      profile.parts.splice(profile.parts.indexOf(part), 1);
      for (const [item, test] of picked) {
        if (test.root !== args.root) continue;
        profile.shown.add(item);
        const message = 'Piwi could not build the command that runs this test.';
        this.results.set(item.id, { state: 'errored', message });
        run.errored(item, new vscode.TestMessage(message));
      }
    }
    profile.starting = false;
    if (![...this.profiles].some((p) => p.starting)) this.endedEarly.clear();
    if (!profile.parts.length) {
      this.profiles.delete(profile);
      run.end();
      return;
    }
    this.finishProfile(profile);
  }

  /**
   * Stop a profile run: its commands' tasks are terminated, and it ends at once, each test it did not show a result
   * for skipped. A run its command started may go on reaching the instance; the published results show it.
   */
  private cancelProfile(profile: ProfileRun): void {
    // Stopped while its coverage is read: it ends now, without it.
    if (this.reading.has(profile)) return this.endProfile(profile);
    if (!this.profiles.has(profile)) return;
    this.terminate(profile.parts.flatMap((p) => (p.ref ? [p.ref] : [])));
    this.profiles.delete(profile);
    for (const part of profile.parts) if (part.timer) clearTimeout(part.timer);
    for (const followed of this.followed.values()) if (followed.profile === profile) followed.profile = null;
    for (const item of profile.tests.keys()) if (!profile.shown.has(item)) profile.run.skipped(item);
    this.endProfile(profile);
  }

  /** Terminate the tasks of these commands. */
  private terminate(refs: readonly string[]): void {
    for (const execution of vscode.tasks.taskExecutions) {
      const definition = execution.task.definition;
      if (definition.type === RUN_TASK_TYPE && refs.includes(definition.ref)) execution.terminate();
    }
  }
}

/**
 * An answer with each spec's URI spelled as VS Code spells a document's (`c%3A`, `%40`…), which the tree compares
 * them with: the service spells them as Node does.
 */
function asEditorUris(answer: TestItemsResult): TestItemsResult {
  const spelled = (uri: string) => (uri ? vscode.Uri.parse(uri).toString() : uri);
  const node = (n: TestTreeNode): TestTreeNode => ({
    ...n,
    uri: n.uri === null ? null : spelled(n.uri),
    test: n.test ? { ...n.test, uri: spelled(n.test.uri) } : null,
    children: n.children.map(node),
  });
  return { contexts: answer.contexts.map((c) => ({ ...c, nodes: c.nodes.map(node) })) };
}

/** A tree that could not be drawn stays as it was; the reads after it go on. */
function drawFailed(e: unknown): void {
  console.error('Piwi: the Testing view could not be drawn:', e);
}

/** Whether a document is a spec on disk: the service answers for those under a Playwright config's folder. */
function isSpec(document: vscode.TextDocument): boolean {
  return document.uri.scheme === 'file' && SPEC_FILE.test(document.uri.path);
}

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, test } from 'vitest';
import type {
  TestAction,
  CoverageResult,
  DesktopJobUpdate,
  DesktopResult,
  FailuresResult,
  FailureTreeNode,
  FileEdit,
  LiveRun,
  RunEnded,
  RunStatusResult,
  StatusResult,
  TestAtResult,
  TestItemsResult,
  TestTreeNode,
} from '@piwitests/editor/protocol';
import { NOTICE_KEYS } from '@piwitests/editor/protocol';
import { CLIENT_WORDS } from '@piwitests/editor/words';
import {
  DONT_SHOW_AGAIN,
  HOLD_FAILURES_CHOICES,
  noticeShown,
  withHiddenMessage,
  OwnRunCounts,
  flakyTestsByRoot,
  isFlakyGroup,
  STATUS_TOOLTIP_COMMANDS,
  serviceDownView,
  RUN_LINE_GLYPHS,
  runLineText,
  NOT_CONNECTED,
  notConnectedNotice,
  DOCUMENT_PATTERN,
  baselinePicks,
  coalesced,
  coverageDecorations,
  hasCoverageMarks,
  pickNotice,
  connectChoices,
  desktopJobNotice,
  disconnectQuestion,
  editedLine,
  failingRuns,
  failureNodes,
  followBlock,
  followEdit,
  importChange,
  locatorChoices,
  recordInto,
  mcpAuthorizationNote,
  mcpConfiguration,
  agentMcpUrl,
  RUNS_MCP_FORMATS,
  agentsTokenKey,
  runsMcpConfiguration,
  runsMcpHeaders,
  openLink,
  openLinkMissing,
  resolveOpenFile,
  runTaskName,
  placedBlock,
  recordedBlockText,
  recordingSummary,
  recordingView,
  refreshingText,
  relativeTime,
  failureRunArgs,
  runsInFiles,
  filesRedraw,
  ownLiveRun,
  runVerdict,
  serviceEnvironment,
  sourceLabel,
  statusBarView,
  statusMenu,
  statusContext,
  testAtRun,
  testDecorations,
  lensLines,
  LENSES_PER_LINE,
  testHoverMarkdown,
  testLineArg,
  testActionsAt,
  testLineAt,
  testActionPicks,
  TEST_HOVER_COMMANDS,
  withBaseline,
  environmentItem,
  withEnvironment,
  writeBlock,
  SPEC_FILE,
  failureMessage,
  liveRunName,
  resultsKey,
  resultsRunName,
  testItemTags,
  failuresViewDescription,
  testOutcome,
  testTree,
  treeHoldsSpec,
  treeTests,
  unfollowedOutcome,
  withSpec,
  type RecordedBlock,
  type TextChange,
  type TextSpan,
  type TreeTest,
  runOptionPicks,
  runStartChoices,
  runStartLine,
  runStartOptions,
  withRunStart,
  breakpointsMode,
  runTakesBreakpoints,
  testCoverageOf,
  runsWindowHtml,
  showsRunsWindowAgain,
} from '../src/glue';

const connected: StatusResult = {
  contexts: [
    {
      root: '/w',
      connected: true,
      serverUrl: 'http://piwi',
      source: 'dotenv',
      projectId: 7,
      projectName: 'Acme',
      branch: 'main',
      locators: 2,
      reachedFiles: 1,
      problem: null,
    },
  ],
};

const run = (over: Partial<NonNullable<RunStatusResult['contexts'][number]['run']>>): RunStatusResult => ({
  contexts: [
    {
      root: '/w',
      branch: 'feature/pay',
      failures: over.failedTests ?? 0,
      run: {
        id: 41,
        status: 'passed',
        startTime: '2026-09-27T10:00:00.000Z',
        totalTests: 120,
        passedTests: 118,
        failedTests: 0,
        flakyTests: 2,
        skippedTests: 0,
        url: 'http://piwi/test-runs/41',
        ...over,
      },
    },
  ],
});

/** A setting of the extension's manifest, from whichever of its groups holds it. */
function manifestSetting(key: string): unknown {
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf-8')) as {
    contributes: { configuration: Array<{ properties: Record<string, unknown> }> };
  };
  return manifest.contributes.configuration.find((group) => key in group.properties)?.properties[key];
}

describe('statusMenu', () => {
  const idle = {
    action: 'refresh' as const,
    recording: null,
    run: {
      active: false,
      stopped: false,
      failed: false,
      pausable: false,
      stoppable: false,
      page: false,
      watchable: false,
      endable: false,
      shared: false,
      shareable: false,
      code: false,
    },
    failing: false,
    flakyRoot: null,
    connected: true,
    latestRun: true,
    spec: false,
  };
  const commands = (entries: ReturnType<typeof statusMenu>) =>
    entries.map((e) => ('separator' in e ? `— ${e.separator}` : e.command));

  test('leads with the item’s action, then the dashboard and the connection, each once', () => {
    expect(commands(statusMenu(idle))).toEqual([
      'piwi.refreshRun',
      '— Dashboard',
      'piwi.openRun',
      'piwi.compareWith',
      '— Connection',
      'piwi.refresh',
      'piwi.connect',
      'piwi.pairPicker',
      'piwi.openSettings',
    ]);
    expect(statusMenu(idle)[0]).toEqual({ command: 'piwi.refreshRun', label: 'Refresh the latest run' });
  });

  test('offers Connect first, once, when the item calls for it, and the log beside a restart', () => {
    const notConnected = commands(statusMenu({ ...idle, action: 'connect', connected: false }));
    expect(notConnected[0]).toBe('piwi.connect');
    expect(notConnected.filter((c) => c === 'piwi.connect')).toHaveLength(1);
    expect(commands(statusMenu({ ...idle, action: 'restart' })).slice(0, 2)).toEqual([
      'piwi.restartService',
      'piwi.openLog',
    ]);
  });

  test('puts a recording’s controls after the item’s action, so Enter never stops a recording', () => {
    const recording = commands(statusMenu({ ...idle, recording: 'paused', spec: true }));
    expect(recording.slice(0, 3)).toEqual(['piwi.refreshRun', 'piwi.stopRecording', 'piwi.resumeRecording']);
    expect(recording).not.toContain('piwi.record');
  });

  test('offers the run’s controls while a run is live, each where its command acts', () => {
    const run = {
      active: true,
      stopped: true,
      failed: false,
      pausable: false,
      stoppable: true,
      page: true,
      watchable: true,
      endable: true,
      shared: false,
      shareable: true,
      code: true,
    };
    // Go to the stopped line first: the state's action, which Enter takes.
    expect(commands(statusMenu({ ...idle, run, failing: true, flakyRoot: '/ws/app' }))).toEqual([
      'piwi.showStop',
      'piwi.refreshRun',
      '— Run control',
      'piwi.resumeRun',
      'piwi.stepRun',
      'piwi.finishRun',
      'piwi.endTest',
      'piwi.showPausedPage',
      'piwi.codeAtStop',
      'piwi.watchWorker',
      'piwi.openRunPage',
      'piwi.shareRunLive',
      'piwi.stopRun',
      '— Dashboard',
      'piwi.rerunFailing',
      'piwi.showFlakyTests',
      'piwi.openRun',
      'piwi.compareWith',
      '— Connection',
      'piwi.refresh',
      'piwi.connect',
      'piwi.pairPicker',
      'piwi.openSettings',
    ]);
    // A held failure takes no Step, and a run another window or a terminal started is theirs to stop.
    const held = commands(statusMenu({ ...idle, run: { ...run, failed: true, stoppable: false } }));
    expect(held).toContain('piwi.resumeRun');
    expect(held).not.toContain('piwi.stepRun');
    expect(held).not.toContain('piwi.finishRun');
    expect(held).not.toContain('piwi.stopRun');
    // A shared run opens its Live menu in place of Share live, and the window's share has it with no run live.
    const shared = commands(statusMenu({ ...idle, run: { ...run, shared: true } }));
    expect(shared).toContain('piwi.liveMenu');
    expect(shared).not.toContain('piwi.shareRunLive');
    expect(commands(statusMenu({ ...idle, run: { ...idle.run, shared: true } }))).toContain('piwi.liveMenu');
  });

  test('opens the flaky tests of the item’s config, and the latest run only while its page is known', () => {
    expect(statusMenu({ ...idle, flakyRoot: '/ws/app' })).toContainEqual({
      command: 'piwi.showFlakyTests',
      label: "Show the run's flaky tests",
      args: ['/ws/app'],
    });
    expect(commands(statusMenu({ ...idle, latestRun: false }))).not.toContain('piwi.openRun');
    expect(commands(statusMenu({ ...idle, connected: false }))).not.toContain('piwi.compareWith');
  });

  test('offers the test at the cursor and Record here on a spec, titled as the catalog titles them', () => {
    const entries = statusMenu({ ...idle, spec: true });
    expect(
      entries.filter((e) => 'command' in e && ['piwi.runTestAtCursor', 'piwi.record'].includes(e.command)),
    ).toEqual([
      { command: 'piwi.runTestAtCursor', label: 'Run the test at the cursor' },
      { command: 'piwi.record', label: 'Record here…' },
    ]);
  });
});

describe('statusBarView', () => {
  const FROM = 'http://piwi, from the workspace .env';
  const LINKS =
    '[Open run #41](command:piwi.openRun) · [Open in dashboard](command:piwi.openInDashboard) · [Compare with…](command:piwi.compareWith)';
  /** The links of a run whose flaky tests the failures view lists: one more, to the config's. */
  const FLAKY_LINKS = LINKS.replace(
    ' · [Open in dashboard]',
    ` · [Show the run's 2 flaky tests](command:piwi.showFlakyTests?${encodeURIComponent('["/w"]')}) · [Open in dashboard]`,
  );

  test('without a Playwright config, says so', () => {
    expect(statusBarView({ contexts: [] }, null)).toMatchObject({ text: '$(piwi-mark) Piwi', action: 'none' });
  });

  test('when not connected, offers Connect with the reason', () => {
    const view = statusBarView(
      { contexts: [{ ...connected.contexts[0]!, connected: false, problem: 'No project chosen.' }] },
      null,
    );
    expect(view).toMatchObject({
      text: '$(plug) Piwi: connect',
      tooltip: 'No project chosen.\n\n[Connect…](command:piwi.connect)',
      action: 'connect',
    });
  });

  test('when the instance does not answer, says so and offers to read it again rather than Connect', () => {
    const problem = 'Could not reach http://piwi: fetch failed';
    const view = statusBarView(
      { contexts: [{ ...connected.contexts[0]!, connected: false, problem, problemKind: 'unreachable' }] },
      null,
    );
    expect(view).toEqual({
      text: '$(piwi-unreachable) Piwi: unreachable',
      tooltip: `${problem}\n\nPiwi reads it again on its own.\n\n[Retry](command:piwi.refresh) · [Restart the editor service](command:piwi.restartService) · [Connect…](command:piwi.connect)`,
      action: 'retry',
      url: null,
      liveUrl: null,
      error: false,
    });
    const refused = statusBarView(
      { contexts: [{ ...connected.contexts[0]!, connected: false, problem: 'Refused.', problemKind: 'refused' }] },
      null,
    );
    expect(refused).toMatchObject({ text: '$(plug) Piwi: connect', action: 'connect' });
  });

  test('when the desktop app does not prove its token, says to restart it, not that it is unreachable', () => {
    const problem =
      "The desktop app's token is not sent to http://127.0.0.1:3000: the server there did not prove it holds the token. Restart or update the desktop app.";
    const view = statusBarView(
      { contexts: [{ ...connected.contexts[0]!, connected: false, problem, problemKind: 'desktop-unproven' }] },
      null,
    );
    expect(view).toEqual({
      text: '$(warning) Piwi: restart the desktop app',
      tooltip: `${problem}\n\n[Retry](command:piwi.refresh) · [Connect…](command:piwi.connect)`,
      action: 'retry',
      url: null,
      liveUrl: null,
      error: false,
    });
  });

  test('a passing run, with its flaky tests; a click reads it again', () => {
    expect(statusBarView(connected, run({}))).toEqual({
      text: '$(pass) Piwi: 118 passed · 2 flaky',
      tooltip: `Run #41 of Acme on feature/pay: 118 passed, 0 failed, 2 flaky, 0 skipped\n\n${FROM}\n\n${LINKS}`,
      action: 'refresh',
      url: 'http://piwi/test-runs/41',
      liveUrl: null,
      error: false,
      flakyRoot: null,
    });
  });

  test("links the run's flaky tests once the failures view lists them, for the config shown", () => {
    const listed = (root: string) => (root === '/w' ? 2 : 0);
    expect(statusBarView(connected, run({}), false, Date.now(), null, undefined, listed).tooltip).toBe(
      `Run #41 of Acme on feature/pay: 118 passed, 0 failed, 2 flaky, 0 skipped\n\n${FROM}\n\n${FLAKY_LINKS}`,
    );
    const one = statusBarView(connected, run({}), false, Date.now(), null, undefined, () => 1).tooltip;
    expect(one).toContain("[Show the run's flaky test](command:piwi.showFlakyTests?");
  });

  test('the tooltip names the reporter the project installs', () => {
    const withReporter: RunStatusResult = { contexts: [{ ...run({}).contexts[0]!, reporterVersion: '0.47.0' }] };
    expect(statusBarView(connected, withReporter).tooltip).toBe(
      `Run #41 of Acme on feature/pay: 118 passed, 0 failed, 2 flaky, 0 skipped\n\n${FROM}\n\nreporter 0.47.0\n\n${LINKS}`,
    );
    const unknown: RunStatusResult = { contexts: [{ ...run({}).contexts[0]!, reporterVersion: null }] };
    expect(statusBarView(connected, unknown).tooltip).not.toContain('reporter');
  });

  test('the tooltip says when the run was read, and whether the next one is pushed or polled', () => {
    const now = Date.parse('2026-09-27T12:00:12.000Z');
    const read = (stream?: 'live' | 'polling'): RunStatusResult => ({
      contexts: [{ ...run({}).contexts[0]!, updatedAt: '2026-09-27T12:00:00.000Z', stream }],
    });
    expect(statusBarView(connected, read('live'), false, now).tooltip.split('\n\n')).toEqual([
      'Run #41 of Acme on feature/pay: 118 passed, 0 failed, 2 flaky, 0 skipped',
      'Updated 12 s ago · live',
      FROM,
      LINKS,
    ]);
    expect(statusBarView(connected, read('polling'), false, now).tooltip).toContain(
      '\n\nUpdated 12 s ago · read every minute\n\n',
    );
    // From a service that does not say when.
    expect(statusBarView(connected, run({}), false, now).tooltip).not.toContain('Updated');
  });

  test('the tooltip shows the names it holds as they are written', () => {
    const named: StatusResult = { contexts: [{ ...connected.contexts[0]!, projectName: 'Shop_*Web*' }] };
    expect(statusBarView(named, run({})).tooltip).toMatch(/^Run #41 of Shop\\_\\\*Web\\\* on feature\/pay: /);
  });

  test('says a run’s status in the dashboard’s words, as the service writes them', () => {
    const timedOut = run({ status: 'timedout' });
    const shown = {
      contexts: [{ ...timedOut.contexts[0]!, run: { ...timedOut.contexts[0]!.run!, statusText: 'timed out' } }],
    };
    expect(statusBarView(connected, shown).text).toBe('$(warning) Piwi: timed out');
  });

  test('a failing run is the alarm only when the service says so', () => {
    const failing = (alarm: boolean) => {
      const runs = run({ status: 'failed', failedTests: 3, passedTests: 115 });
      return { contexts: [{ ...runs.contexts[0]!, alarm }] };
    };
    // CI failures the developer did not cause: counted, never the alarm.
    expect(statusBarView(connected, failing(false))).toMatchObject({
      text: '$(error) Piwi: 3 failing',
      action: 'refresh',
      error: false,
    });
    expect(statusBarView(connected, failing(true)).error).toBe(true);
    // A run in progress is never the alarm.
    const running = run({ status: 'running', failedTests: 1, passedTests: 40 });
    expect(statusBarView(connected, { contexts: [{ ...running.contexts[0]!, alarm: true }] }).error).toBe(false);
  });

  test('counts the tests still failing after the local runs, and those they fixed', () => {
    const local = (counts: { failingTests: number; resolved: number; overlays: number }): RunStatusResult => {
      const runs = run({ status: 'failed', failedTests: 3, passedTests: 115, flakyTests: 0 });
      return { contexts: [{ ...runs.contexts[0]!, ...counts }] };
    };
    const view = statusBarView(connected, local({ failingTests: 2, resolved: 1, overlays: 2 }));
    expect(view).toMatchObject({ text: '$(error) Piwi: 2 failing', error: false });
    expect(view.tooltip).toBe(
      `Run #41 of Acme on feature/pay: 115 passed, 3 failed, 0 flaky, 0 skipped\n\n2 local runs since · 1 test fixed locally · 2 failing\n\n${FROM}\n\n${LINKS}`,
    );
    expect(statusBarView(connected, local({ failingTests: 0, resolved: 3, overlays: 1 }))).toMatchObject({
      text: '$(pass) Piwi: 3 fixed locally',
      tooltip: expect.stringContaining('\n\n1 local run since · 3 tests fixed locally\n\n'),
      error: false,
    });
    expect(statusBarView(connected, local({ failingTests: 1, resolved: 0, overlays: 1 }))).toMatchObject({
      text: '$(error) Piwi: 1 failing',
      tooltip: expect.stringContaining('\n\n1 local run since · 0 tests fixed locally · 1 failing\n\n'),
    });
    // A local run that broke more tests than the run failed counts them all as failing, never as still failing.
    expect(statusBarView(connected, local({ failingTests: 5, resolved: 0, overlays: 1 })).tooltip).toContain(
      ': 115 passed, 3 failed, 0 flaky, 0 skipped\n\n1 local run since · 0 tests fixed locally · 5 failing\n\n',
    );
    expect(statusBarView(connected, local({ failingTests: 3, resolved: 0, overlays: 0 })).tooltip).not.toContain(
      'local run',
    );
  });

  test('says how many tests the failed results are when a test fails on several Playwright projects', () => {
    const projects = (status: string): RunStatusResult => {
      const runs = run({ status, failedTests: 2, passedTests: 116, flakyTests: 0 });
      return { contexts: [{ ...runs.contexts[0]!, failingTests: 1, resolved: 0, overlays: 0 }] };
    };
    const view = statusBarView(connected, projects('failed'));
    expect(view.text).toBe('$(error) Piwi: 1 failing');
    expect(view.tooltip).toMatch(
      /^Run #41 of Acme on feature\/pay: 116 passed, 2 failed \(1 test\), 0 flaky, 0 skipped\n/,
    );
    // While the run goes on, the item and the tooltip count its failed results alike.
    const running = statusBarView(connected, projects('running'));
    expect(running.text).toBe('$(loading~spin) Piwi: 118 of 120 · 2 failed');
    expect(running.tooltip).toMatch(/: 116 passed, 2 failed, 0 flaky, 0 skipped\n/);
  });

  test('the count the editor’s own run told last, kept past its session until the instance’s reaches it or the run ends', () => {
    const instance: LiveRun = {
      runId: 124,
      status: 'running',
      done: 4,
      total: 9,
      failed: 1,
      startedAt: '2026-09-27T11:00:00.000Z',
      own: true,
      ref: 'ed-1',
    };
    const told = { done: 6, total: 9, failed: 2 };
    const counts = new OwnRunCounts();
    expect(counts.count('ed-1', undefined, instance)).toBeUndefined();
    expect(counts.count('ed-1', told, instance)).toEqual(told);
    expect(counts.count('ed-1', undefined, instance)).toEqual(told);
    // Another run under the ref, a rerun, is counted by the instance alone.
    expect(counts.count('ed-1', undefined, { ...instance, runId: 125 })).toBeUndefined();
    expect(counts.count('ed-1', undefined, instance)).toBeUndefined();
    // The instance says the run ends.
    counts.count('ed-1', told, instance);
    expect(counts.count('ed-1', undefined, { ...instance, status: 'finalizing' })).toBeUndefined();
    expect(counts.count('ed-1', undefined, instance)).toBeUndefined();
    // The instance's count reached it.
    counts.count('ed-1', told, instance);
    expect(counts.count('ed-1', undefined, { ...instance, done: 6 })).toBeUndefined();
    expect(counts.count('ed-1', undefined, instance)).toBeUndefined();
  });

  test('a run in progress, the editor’s own or one on the branch, in the item and beside the latest run', () => {
    const inProgress: LiveRun = {
      runId: 124,
      status: 'running',
      done: 4,
      total: 9,
      failed: 1,
      startedAt: '2026-09-27T11:00:00.000Z',
      own: true,
    };
    const live = (over: Partial<LiveRun> | null): RunStatusResult => {
      const runs = run({ status: 'failed', failedTests: 3, passedTests: 115, flakyTests: 0 });
      return { contexts: [{ ...runs.contexts[0]!, failingTests: 3, live: over && { ...inProgress, ...over } }] };
    };
    expect(statusBarView(connected, live({}))).toMatchObject({
      text: '$(loading~spin) Piwi: run #124 · 4 of 9 · 1 failed · yours',
      tooltip: `Run #41 of Acme on feature/pay: 115 passed, 3 failed, 0 flaky, 0 skipped\n\nYour run #124 is running: 4 of 9 · 1 failed\n\n${FROM}\n\n${LINKS}`,
      action: 'refresh',
      liveUrl: null,
      error: false,
    });
    expect(statusBarView(connected, live({ own: false, failed: 0 }))).toMatchObject({
      text: '$(loading~spin) Piwi: run #124 · 4 of 9',
      tooltip: expect.stringContaining('\n\nRun #124 is running: 4 of 9\n\n'),
    });
    // Another's run says where it comes from in the tooltip alone.
    expect(statusBarView(connected, live({ own: false, failed: 0, from: 'from the desktop app' }))).toMatchObject({
      text: '$(loading~spin) Piwi: run #124 · 4 of 9',
      tooltip: expect.stringContaining('\n\nRun #124 (from the desktop app) is running: 4 of 9\n\n'),
    });
    // Another's run names its branch, the developer's own the short form.
    expect(statusBarView(connected, live({ own: false, ci: true, failed: 0, branch: 'feature-x' }))).toMatchObject({
      text: '$(loading~spin) Piwi: CI run #124 on feature-x · 4 of 9',
      tooltip: expect.stringContaining('\n\nCI run #124 on feature-x is running: 4 of 9\n\n'),
    });
    expect(statusBarView(connected, live({ branch: 'feature-x' }))).toMatchObject({
      text: '$(loading~spin) Piwi: run #124 · 4 of 9 · 1 failed · yours',
    });
    // A test that may be stuck counts beside the run's results.
    expect(statusBarView(connected, live({ stuck: 1 }))).toMatchObject({
      text: '$(loading~spin) Piwi: run #124 · 4 of 9 · 1 failed · 1 stuck? · yours',
      tooltip: expect.stringContaining('\n\nYour run #124 is running: 4 of 9 · 1 failed · 1 stuck?\n\n'),
    });
    // An agent's run is never the person's own.
    expect(statusBarView(connected, live({ label: 'Started by Claude Code' }))).toMatchObject({
      text: '$(loading~spin) Piwi: run #124 · 4 of 9 · 1 failed · Started by Claude Code',
      tooltip: expect.stringContaining('\n\nRun #124 (Started by Claude Code) is running: 4 of 9 · 1 failed\n\n'),
    });
    // The editor's own run counts from its own process's events, which the instance may not have heard yet.
    const told = (ref: string) =>
      ref === 'ed-1'
        ? { total: 9, done: 6, failed: 2, flaky: 0, skipped: 0, status: 'running' as const, failure: null }
        : undefined;
    expect(statusBarView(connected, live({ ref: 'ed-1' }), false, Date.now(), null, told)).toMatchObject({
      text: '$(loading~spin) Piwi: run #124 · 6 of 9 · 2 failed · yours',
      tooltip: expect.stringContaining('\n\nYour run #124 is running: 6 of 9 · 2 failed\n\n'),
    });
    // Another's run, or one the events do not count, keeps the instance's count.
    expect(statusBarView(connected, live({ ref: 'ed-2' }), false, Date.now(), null, told).text).toBe(
      '$(loading~spin) Piwi: run #124 · 4 of 9 · 1 failed · yours',
    );
    expect(statusBarView(connected, live({ ref: 'ed-1', own: false }), false, Date.now(), null, told).text).toBe(
      '$(loading~spin) Piwi: run #124 · 4 of 9 · 1 failed',
    );
    // Its session ended: the count it told last stays until the instance's reaches it, so it never goes back.
    const counts = new OwnRunCounts();
    let session: typeof told = told;
    const kept = (ref: string, instance: LiveRun) => counts.count(ref, session(ref), instance);
    expect(statusBarView(connected, live({ ref: 'ed-1' }), false, Date.now(), null, kept).text).toBe(
      '$(loading~spin) Piwi: run #124 · 6 of 9 · 2 failed · yours',
    );
    session = () => undefined;
    expect(statusBarView(connected, live({ ref: 'ed-1' }), false, Date.now(), null, kept).text).toBe(
      '$(loading~spin) Piwi: run #124 · 6 of 9 · 2 failed · yours',
    );
    expect(statusBarView(connected, live({ ref: 'ed-1', done: 7 }), false, Date.now(), null, kept).text).toBe(
      '$(loading~spin) Piwi: run #124 · 7 of 9 · 1 failed · yours',
    );
    expect(statusBarView(connected, live({ ref: 'ed-1' }), false, Date.now(), null, kept).text).toBe(
      '$(loading~spin) Piwi: run #124 · 4 of 9 · 1 failed · yours',
    );
    // With its page, the run in progress is linked first, its number named: the latest run's link stays beside it.
    const linked = statusBarView(connected, live({ url: 'http://piwi/test-runs/124' }));
    expect(linked.liveUrl).toBe('http://piwi/test-runs/124');
    expect(linked.url).toBe('http://piwi/test-runs/41');
    expect(linked.tooltip).toContain(
      '[Open run #124 (running)](command:piwi.openLiveRun) · [Open run #41](command:piwi.openRun) · ',
    );
    // The editor's own run shows whichever config the active file belongs to; another config's run does not.
    const other: StatusResult = {
      contexts: [connected.contexts[0]!, { ...connected.contexts[0]!, root: '/w/admin', label: 'admin' }],
    };
    const runs = live({ url: 'http://piwi/test-runs/124' });
    const elsewhere: RunStatusResult = {
      contexts: [runs.contexts[0]!, { ...runs.contexts[0]!, root: '/w/admin', live: null }],
    };
    expect(statusBarView(other, elsewhere, false, Date.now(), '/w/admin/tests/a.spec.ts').text).toBe(
      '$(loading~spin) Piwi: run #124 · 4 of 9 · 1 failed · yours',
    );
    const notOwn: RunStatusResult = {
      contexts: [{ ...elsewhere.contexts[0]!, live: { ...inProgress, own: false } }, elsewhere.contexts[1]!],
    };
    expect(statusBarView(other, notOwn, false, Date.now(), '/w/admin/tests/a.spec.ts').text).not.toContain('run #124');
    // Once it ended, the latest run again.
    expect(statusBarView(connected, live(null)).text).toBe('$(error) Piwi: 3 failing');
    // On a branch without a run yet.
    const first: RunStatusResult = {
      contexts: [{ root: '/w', branch: 'wip', run: null, failures: 0, live: { ...inProgress, done: 0, failed: 0 } }],
    };
    expect(statusBarView(connected, first)).toMatchObject({
      text: '$(loading~spin) Piwi: run #124 · 0 of 9 · yours',
      tooltip: `No run of Acme on wip yet\n\nYour run #124 is running: 0 of 9\n\n${FROM}\n\n[Open in dashboard](command:piwi.openInDashboard) · [Compare with…](command:piwi.compareWith)`,
      action: 'refresh',
    });
  });

  test('the files are drawn again when the latest run changes, not while a run in progress moves', () => {
    const latest = run({ status: 'failed', failedTests: 1 });
    const moving: RunStatusResult = {
      contexts: [
        {
          ...latest.contexts[0]!,
          live: { runId: 124, status: 'running', done: 1, total: 9, failed: 0, startedAt: '', own: true },
          stream: 'live',
          updatedAt: '2026-09-27T11:00:00.000Z',
        },
      ],
    };
    expect(runsInFiles(moving)).toBe(runsInFiles(latest));
    expect(runsInFiles(run({}))).not.toBe(runsInFiles(latest));
    // A test of the run in progress that begins or ends draws the tests' lines again.
    const testing = {
      contexts: [{ ...moving.contexts[0]!, liveTests: [{ testCaseId: 1, status: 'running' as const }] }],
    };
    expect(runsInFiles(testing)).not.toBe(runsInFiles(moving));
    expect(filesRedraw(latest, moving)).toBe('none');
    expect(filesRedraw(moving, testing)).toBe('tests');
    expect(
      filesRedraw(testing, {
        contexts: [{ ...testing.contexts[0]!, liveTests: [{ testCaseId: 1, status: 'passed' }] }],
      }),
    ).toBe('tests');
    expect(filesRedraw(testing, run({}))).toBe('all');
    // So does a test of a run the editor follows, as its worker tells it: paused at a stop.
    expect(
      filesRedraw(testing, {
        contexts: [
          {
            ...testing.contexts[0]!,
            runTests: [
              {
                uri: 'file:///w/tests/cart.spec.ts',
                title: ['adds a mug'],
                status: 'paused',
                words: 'paused, line 4,',
              },
            ],
          },
        ],
      }),
    ).toBe('tests');
    // And a test of a run in a config no instance reads, which the contexts leave out.
    expect(
      filesRedraw(testing, {
        ...testing,
        runTests: [
          {
            root: '/w2',
            tests: [
              { uri: 'file:///w2/tests/cart.spec.ts', title: ['adds a mug'], status: 'running', words: 'running' },
            ],
          },
        ],
      }),
    ).toBe('tests');
    expect(filesRedraw(null, latest)).toBe('all');
    expect(filesRedraw(null, null)).toBe('none');
    // The failures view's first node follows the editor's own run alone.
    expect(ownLiveRun(moving)).not.toBe(ownLiveRun(latest));
    const other = { contexts: [{ ...moving.contexts[0]!, live: { ...moving.contexts[0]!.live!, own: false } }] };
    expect(ownLiveRun(other)).toBe(ownLiveRun(latest));
  });

  test('a running run shows its progress', () => {
    expect(
      statusBarView(connected, run({ status: 'running', passedTests: 40, failedTests: 1, flakyTests: 0 })),
    ).toMatchObject({ text: '$(loading~spin) Piwi: 41 of 120 · 1 failed', action: 'refresh' });
  });

  test('an interrupted run names its status', () => {
    expect(statusBarView(connected, run({ status: 'interrupted' })).text).toBe('$(warning) Piwi: interrupted');
  });

  test('a branch without a run', () => {
    const view = statusBarView(connected, { contexts: [{ root: '/w', branch: 'wip', run: null, failures: 0 }] });
    expect(view).toMatchObject({
      text: '$(piwi-mark) Piwi: no run',
      tooltip: `No run of Acme on wip yet\n\n${FROM}\n\n[Open in dashboard](command:piwi.openInDashboard) · [Compare with…](command:piwi.compareWith)`,
      action: 'refresh',
    });
  });

  test('while a click reads the run again, the item’s icon spins', () => {
    expect(refreshingText('$(error) Piwi: 2 failing')).toBe('$(loading~spin) Piwi: 2 failing');
    expect(refreshingText('Piwi')).toBe('$(loading~spin) Piwi');
  });

  describe('with several Playwright configs', () => {
    const shop = connected.contexts[0]!;
    const admin = { ...shop, root: '/w/apps/admin', label: 'apps/admin', projectName: 'Admin' };
    const several: StatusResult = { contexts: [{ ...shop, label: 'w' }, admin] };
    const runs: RunStatusResult = {
      contexts: [
        run({}).contexts[0]!,
        {
          ...run({ id: 300, status: 'failed', failedTests: 2, passedTests: 10, url: 'http://piwi/test-runs/300' })
            .contexts[0]!,
          root: '/w/apps/admin',
          branch: 'main',
        },
      ],
    };

    test('speaks for the config of the active file, the deepest that holds it', () => {
      const view = statusBarView(several, runs, false, Date.now(), '/w/apps/admin/tests/users.spec.ts');
      expect(view).toMatchObject({
        text: '$(error) Piwi: 2 failing',
        url: 'http://piwi/test-runs/300',
        error: false,
      });
      expect(view.tooltip.split('\n\n').slice(0, 2)).toEqual([
        'Run #300 of Admin on main: 10 passed, 2 failed, 2 flaky, 0 skipped',
        "The active file's Playwright config, in apps/admin (one of 2)",
      ]);
      expect(statusBarView(several, runs, false, Date.now(), '/w/tests/login.spec.ts')).toMatchObject({
        text: '$(pass) Piwi: 118 passed · 2 flaky',
        url: 'http://piwi/test-runs/41',
      });
    });

    test('without an active file in a config, the first connected one, and says how to see another', () => {
      for (const file of [null, '/elsewhere/notes.md']) {
        const view = statusBarView(several, runs, false, Date.now(), file);
        expect(view.url).toBe('http://piwi/test-runs/41');
        expect(view.tooltip.split('\n\n')[1]).toBe(
          'The Playwright config in w (one of 2): open a file of another one to see its run',
        );
      }
      const first = statusBarView({ contexts: [{ ...shop, connected: false, problem: 'No project.' }, admin] }, runs);
      expect(first.url).toBe('http://piwi/test-runs/300');
      expect(statusContext(several.contexts, null)?.root).toBe('/w');
      expect(statusContext([], '/w/a.ts')).toBeNull();
    });

    test('a config that is not connected says so for its files, whatever the others read', () => {
      const unlinked = { ...admin, connected: false, problem: 'No project is linked to apps/admin.' };
      const view = statusBarView({ contexts: [shop, unlinked] }, runs, false, Date.now(), '/w/apps/admin/a.spec.ts');
      expect(view).toMatchObject({ text: '$(plug) Piwi: connect', action: 'connect', url: null });
      expect(view.tooltip.split('\n\n').slice(0, 2)).toEqual([
        'No project is linked to apps/admin.',
        "The active file's Playwright config, in apps/admin (one of 2)",
      ]);
      const down = { ...admin, connected: false, problem: 'Down.', problemKind: 'unreachable' as const };
      expect(statusBarView({ contexts: [shop, down] }, runs, false, Date.now(), '/w/apps/admin/a.ts').action).toBe(
        'retry',
      );
    });

    test('without a label, the folder’s name', () => {
      const older: StatusResult = { contexts: [shop, { ...admin, label: undefined }] };
      expect(statusBarView(older, runs, false, Date.now(), '/w/apps/admin/a.ts').tooltip).toContain(
        "The active file's Playwright config, in admin (one of 2)",
      );
    });
  });
});

describe('relativeTime', () => {
  test('in seconds, minutes, hours, then days', () => {
    const at = '2026-09-27T12:00:00.000Z';
    const ago = (ms: number) => relativeTime(at, Date.parse(at) + ms);
    expect(ago(400)).toBe('just now');
    expect(ago(-5_000)).toBe('just now');
    expect(ago(12_000)).toBe('12 s ago');
    expect(ago(59_999)).toBe('59 s ago');
    expect(ago(60_000)).toBe('1 min ago');
    expect(ago(4 * 60_000 + 30_000)).toBe('4 min ago');
    expect(ago(2 * 3_600_000)).toBe('2 h ago');
    expect(ago(3 * 86_400_000 + 5)).toBe('3 d ago');
    expect(relativeTime('not a time', 0)).toBe('just now');
  });
});

describe('the runs’ MCP server', () => {
  test('is a VS Code mcp.json naming the window’s server with its token as a bearer header', () => {
    expect(runsMcpHeaders('t0ken')).toEqual({ Authorization: 'Bearer t0ken' });
    expect(JSON.parse(runsMcpConfiguration('http://127.0.0.1:41234/mcp', 't0ken'))).toEqual({
      servers: {
        'piwi-runs': { type: 'http', url: 'http://127.0.0.1:41234/mcp', headers: { Authorization: 'Bearer t0ken' } },
      },
    });
  });

  test('is the mcpServers entry of type http Claude Code and Cursor read', () => {
    expect(JSON.parse(runsMcpConfiguration('http://127.0.0.1:41234/mcp', 't0ken', 'mcpServers'))).toEqual({
      mcpServers: {
        'piwi-runs': { type: 'http', url: 'http://127.0.0.1:41234/mcp', headers: { Authorization: 'Bearer t0ken' } },
      },
    });
    expect(RUNS_MCP_FORMATS.map((f) => f.format)).toEqual(['mcpServers', 'vscode']);
  });

  test('keeps a token per workspace', () => {
    expect(agentsTokenKey('file:///work/shop')).toBe('piwi.agentsToken file:///work/shop');
    expect(agentsTokenKey('file:///work/shop')).not.toBe(agentsTokenKey('file:///work/blog'));
    expect(agentsTokenKey(null)).toBe('piwi.agentsToken');
  });
});

describe('agentMcpUrl', () => {
  const desktop = {
    label: 'Piwi (127.0.0.1:3000)',
    url: 'http://127.0.0.1:3000/mcp',
    headers: { Authorization: 'Bearer pd_desktop' },
    authorization: 'key' as const,
    desktop: true as const,
  };
  test('leaves the desktop app’s run tools out while the window lists its own runs’ server', () => {
    expect(agentMcpUrl(desktop, true)).toBe('http://127.0.0.1:3000/mcp?runs=off');
    expect(agentMcpUrl(desktop, false)).toBe('http://127.0.0.1:3000/mcp');
  });
  test('keeps another instance’s address whole', () => {
    const { desktop: _desktop, ...instance } = { ...desktop, url: 'https://piwi.example.com/mcp?modules=core' };
    expect(agentMcpUrl(instance, true)).toBe('https://piwi.example.com/mcp?modules=core');
  });
});

describe('mcpConfiguration', () => {
  const keyed = {
    label: 'Piwi (a)',
    url: 'https://a/mcp',
    headers: { Authorization: 'Bearer pd_x' },
    authorization: 'key' as const,
  };
  const signIn = { label: 'Piwi (b)', url: 'http://b/mcp', headers: {}, authorization: 'sign-in' as const };

  test('is a VS Code mcp.json with the key in a header, and none for an agent that signs in', () => {
    expect(JSON.parse(mcpConfiguration([keyed, signIn]))).toEqual({
      servers: {
        piwi: { type: 'http', url: 'https://a/mcp', headers: { Authorization: 'Bearer pd_x' } },
        'piwi-2': { type: 'http', url: 'http://b/mcp' },
      },
    });
    // The shape Cursor and Claude Code read.
    expect(JSON.parse(mcpConfiguration([keyed], 'mcpServers'))).toEqual({
      mcpServers: { piwi: { type: 'http', url: 'https://a/mcp', headers: { Authorization: 'Bearer pd_x' } } },
    });
  });

  test('says whether it holds a key, or that the agent signs in', () => {
    expect(mcpAuthorizationNote([keyed, signIn])).toBe(
      'It holds your API key: paste it in your user settings, not in the repository.',
    );
    expect(mcpAuthorizationNote([signIn])).toBe(
      'It holds no key. The first time the agent connects, it opens the instance in your browser to sign in.',
    );
    expect(mcpAuthorizationNote([{ ...signIn, authorization: 'none' }])).toBe('');
  });
});

describe('Piwi: Disconnect', () => {
  test('asks about what is saved, and nothing when nothing is', () => {
    expect(disconnectQuestion('https://piwi.corp', 'Shop')).toBe(
      'forget https://piwi.corp, the project, and the API key saved for it?',
    );
    expect(disconnectQuestion(null, 'Shop')).toBe('forget the project Shop saved for the desktop app?');
    expect(disconnectQuestion(null, null)).toBeNull();
    expect(disconnectQuestion(null, null, true)).toBe('forget the choice of the desktop app?');
    expect(disconnectQuestion('https://piwi.corp', 'Shop', true)).toBe(
      'forget https://piwi.corp, the project, and the API key saved for it, and the choice of the desktop app?',
    );
  });

  test('the desktop app is named as a source', () => {
    expect(sourceLabel('desktop')).toBe('the Piwi desktop app');
  });
});

describe('the desktop app beside another instance', () => {
  const desktop: DesktopResult = {
    url: 'http://127.0.0.1:3000',
    projects: [{ id: 3, name: 'Shop' }],
    linked: { id: 3, name: 'Shop' },
  };
  const team = { ...connected, desktopUrl: 'http://127.0.0.1:3000' };
  team.contexts = [{ ...connected.contexts[0]!, instance: { serverUrl: 'http://piwi', source: 'dotenv' } }];

  test('Connect offers the app, the instance the workspace names, and another one', () => {
    expect(connectChoices(team, desktop, null)).toEqual([
      {
        target: 'desktop',
        label: '$(device-desktop) The Piwi desktop app',
        description: 'http://127.0.0.1:3000',
        detail: 'Runs on this machine; this folder is linked there to the project Shop.',
        serverUrl: null,
      },
      {
        target: 'instance',
        label: '$(server) http://piwi',
        description: 'in use',
        detail: 'From the workspace .env.',
        serverUrl: 'http://piwi',
      },
      {
        target: 'other',
        label: '$(globe) Another instance…',
        description: '',
        detail: 'A Piwi server, by its address.',
        serverUrl: null,
      },
    ]);
  });

  test('with the app in use, Connect still offers the instance to go back to', () => {
    const onDesktop: StatusResult = {
      ...team,
      contexts: [{ ...team.contexts[0]!, serverUrl: 'http://127.0.0.1:3000', source: 'desktop' }],
    };
    const [app, instance] = connectChoices(onDesktop, desktop, null);
    expect(app).toMatchObject({ description: 'http://127.0.0.1:3000 · in use' });
    expect(instance).toMatchObject({ target: 'instance', serverUrl: 'http://piwi', description: '' });
    // Only saved in the settings: offered from there.
    const saved = { ...onDesktop, contexts: [{ ...onDesktop.contexts[0]!, instance: null }] };
    expect(connectChoices(saved, desktop, 'https://piwi.corp')[1]).toMatchObject({
      serverUrl: 'https://piwi.corp',
      detail: 'From the Piwi settings.',
    });
  });

  test('the status bar says when the app runs unused, or was chosen and does not run', () => {
    expect(statusBarView(team, run({})).tooltip).toMatch(/desktop app runs on this machine: Piwi: Connect to use it/);
    expect(statusBarView(connected, run({}), true).tooltip).toMatch(/chosen with Piwi: Connect, is not running/);
    expect(statusBarView(connected, run({})).tooltip).not.toMatch(/desktop/);
  });
});

describe('the coverage marks of a file', () => {
  const mapped: CoverageResult = {
    uri: 'file:///shop/src/Web/Services/BasketService.cs',
    state: 'mapped',
    executed: [
      { start: 8, end: 9, tests: 2 },
      { start: 17, end: 30, tests: 1 },
    ],
    notRun: [{ start: 11, end: 11 }],
    changed: [{ start: 13, end: 13 }],
    tests: 2,
    executedLines: 6,
    executableLines: 7,
    blob: 'a'.repeat(40),
    label: '6 of 7 lines run by 2 tests · 1 line changed since the coverage run',
  };

  test('are the lines run, not run and changed since the coverage run, within the file', () => {
    expect(coverageDecorations(mapped, 20, true)).toEqual({
      run: [
        { start: 8, end: 9 },
        { start: 17, end: 19 },
      ],
      notRun: [{ start: 11, end: 11 }],
      changed: [{ start: 13, end: 13 }],
      uncovered: [],
    });
    // Lines past the end of the file as it stands now are not drawn.
    expect(coverageDecorations(mapped, 10, true).run).toEqual([{ start: 8, end: 9 }]);
  });

  test('are none while hidden, and none for a file whose coverage marks no line', () => {
    const none = { run: [], notRun: [], changed: [], uncovered: [] };
    expect(coverageDecorations(mapped, 20, false)).toEqual(none);
    expect(coverageDecorations(null, 20, true)).toEqual(none);
    const other = { ...mapped, state: 'other-version' as const, executed: [], notRun: [], changed: [], blob: null };
    expect(coverageDecorations(other, 20, true)).toEqual(none);
    expect(hasCoverageMarks(mapped)).toBe(true);
    expect(hasCoverageMarks(other)).toBe(false);
    expect(hasCoverageMarks({ ...other, state: 'none' })).toBe(false);
  });

  test('are the uncovered changes of a file no test reaches', () => {
    const uncovered: CoverageResult = {
      ...mapped,
      state: 'none',
      executed: [],
      notRun: [],
      changed: [],
      tests: 0,
      executedLines: 0,
      executableLines: null,
      blob: null,
      label: '3 lines changed since main, and no test reaches this file',
      uncovered: [
        { start: 0, end: 0 },
        { start: 2, end: 30 },
      ],
    };
    expect(hasCoverageMarks(uncovered)).toBe(true);
    expect(coverageDecorations(uncovered, 10, true)).toEqual({
      run: [],
      notRun: [],
      changed: [],
      uncovered: [
        { start: 0, end: 0 },
        { start: 2, end: 9 },
      ],
    });
    expect(coverageDecorations(uncovered, 10, false).uncovered).toEqual([]);
  });

  test('are read in C# files too', () => {
    expect(DOCUMENT_PATTERN).toMatch(/[{,]cs[,}]/);
    expect(DOCUMENT_PATTERN).toContain('cshtml');
    expect(DOCUMENT_PATTERN).toContain('razor');
  });
});

describe('the lenses above a file’s lines', () => {
  const line = (at: number, title: string, status?: 'passed') => ({ line: at, title, ...(status ? { status } : {}) });
  test('leave out a test’s own line, a blank title, a line outside the document and a stopped line', () => {
    const summary = {
      file: line(0, '3 tests in Piwi'),
      lines: [
        line(2, 'passed in its latest run', 'passed'),
        line(3, '2 tests · click'),
        line(4, ' '),
        line(-1, 'before the file'),
        line(9, 'past its end'),
        line(5, '1 test · fill'),
      ],
    };
    expect(lensLines(summary, 9).map((l) => l.title)).toEqual(['3 tests in Piwi', '2 tests · click', '1 test · fill']);
    expect(lensLines(summary, 9, new Set([3])).map((l) => l.title)).toEqual(['3 tests in Piwi', '1 test · fill']);
  });

  test('hold eight on a line at most, as Code Vision’s slots', () => {
    const many = Array.from({ length: LENSES_PER_LINE + 3 }, (_, i) => line(4, `lens ${i}`));
    expect(lensLines({ file: null, lines: many }, 9).map((l) => l.title)).toEqual(
      many.slice(0, LENSES_PER_LINE).map((l) => l.title),
    );
  });
});

describe('the tests of a file', () => {
  test('are drawn with their latest result, a failing one over its whole body', () => {
    expect(
      testDecorations([
        { line: 0, title: '2 tests in Piwi' },
        {
          line: 3,
          title: 'failing in run #124 · passed 1 of 4 runs',
          status: 'failed',
          endLine: 6,
          failure: {
            line: 5,
            headline: 'not found',
            message: null,
            executionId: 90,
            url: 'http://piwi/test-run-cases/90',
          },
          command: {
            title: 'Open in dashboard',
            command: 'piwi.openInDashboard',
            arguments: ['http://piwi/test-cases/9'],
          },
          testCaseId: 9,
        },
        { line: 8, title: 'passed in its latest run · passed 4 of 4 runs', status: 'passed', endLine: 10 },
      ]),
    ).toEqual([
      {
        status: 'failed',
        line: 3,
        failingUntil: 6,
        failingLine: 5,
        hover: '**Piwi**: failing in run #124 · passed 1 of 4 runs',
        dashboardUrl: 'http://piwi/test-cases/9',
        testCaseId: 9,
        actions: false,
      },
      {
        status: 'passed',
        line: 8,
        failingUntil: null,
        failingLine: null,
        hover: '**Piwi**: passed in its latest run · passed 4 of 4 runs',
        dashboardUrl: null,
        testCaseId: null,
        actions: false,
      },
    ]);
  });

  test('a test the run in progress runs shows it, without a tint', () => {
    expect(
      testDecorations([
        { line: 2, title: 'running in your run #130 · passed 4 of 4 runs', status: 'running', endLine: 4 },
      ]),
    ).toEqual([
      {
        status: 'running',
        line: 2,
        failingUntil: null,
        failingLine: null,
        hover: '**Piwi**: running in your run #130 · passed 4 of 4 runs',
        dashboardUrl: null,
        testCaseId: null,
        actions: false,
      },
    ]);
  });

  test('a test’s gutter hover runs it and opens it in the dashboard, with the commands it is trusted with', () => {
    const [test] = testDecorations([
      {
        line: 3,
        title: 'passed in its latest run · passed 4 of 4 runs',
        status: 'passed',
        command: {
          title: 'Open in dashboard',
          command: 'piwi.openInDashboard',
          arguments: ['http://piwi/test-cases/9'],
        },
        testCaseId: 9,
        actions: [
          {
            group: 'run',
            section: '',
            kind: 'run',
            title: 'Run with Piwi',
            command: { title: 'Run', command: 'piwi.runTests', arguments: [] },
          },
        ],
      },
    ]);
    const run = encodeURIComponent(JSON.stringify([{ uri: 'file:///w/a.spec.ts', testIds: [9] }]));
    const open = encodeURIComponent(JSON.stringify(['http://piwi/test-cases/9']));
    const more = encodeURIComponent(JSON.stringify([{ uri: 'file:///w/a.spec.ts', line: 3 }]));
    expect(testHoverMarkdown(test!, 'file:///w/a.spec.ts')).toBe(
      `**Piwi**: passed in its latest run · passed 4 of 4 runs\n\n[Run](command:piwi.runTests?${run}) · [Open in dashboard](command:piwi.openInDashboard?${open}) · [More…](command:piwi.testActions?${more})`,
    );
    // With its card, the card takes the result's place, the links kept.
    expect(testHoverMarkdown(test!, 'file:///w/a.spec.ts', '**Piwi** · pays\n\nNo result yet')).toBe(
      `**Piwi** · pays\n\nNo result yet\n\n[Run](command:piwi.runTests?${run}) · [Open in dashboard](command:piwi.openInDashboard?${open}) · [More…](command:piwi.testActions?${more})`,
    );
    expect(TEST_HOVER_COMMANDS).toEqual(['piwi.openInDashboard', 'piwi.runTests', 'piwi.testActions']);
    // A service that gives neither: the result alone.
    const [bare] = testDecorations([{ line: 3, title: 'never run', status: 'unknown' }]);
    expect(testHoverMarkdown(bare!, 'file:///w/a.spec.ts')).toBe('**Piwi**: never run');
  });

  test('a failing test whose failing line changed since the run keeps its tint', () => {
    const failure = {
      line: 5,
      headline: 'not found',
      message: null,
      executionId: 90,
      url: 'http://piwi/test-run-cases/90',
    };
    const [edited] = testDecorations([
      {
        line: 3,
        title: 'failing in run #124, its line edited since · passed 1 of 4 runs',
        status: 'failed',
        endLine: 6,
        failure: { ...failure, state: 'edited' },
      },
    ]);
    expect(edited).toMatchObject({ status: 'failed', failingUntil: 6, failingLine: 5 });
    expect(edited!.hover).toBe('**Piwi**: failing in run #124, its line edited since · passed 1 of 4 runs');
  });

  test('a test’s hover shows the instance’s text as written', () => {
    const [test] = testDecorations([
      {
        line: 2,
        title:
          'flaky in its latest run · passed 3 of 4 runs · flaky score 40 · [timing](command:piwi.openInDashboard) · in __smoke__',
        status: 'flaky',
      },
    ]);
    expect(test!.hover).toBe(
      '**Piwi**: flaky in its latest run · passed 3 of 4 runs · flaky score 40 · \\[timing\\](command:piwi.openInDashboard) · in \\_\\_smoke\\_\\_',
    );
  });

  test('the status bar says when the checked-out branch has no run yet', () => {
    const onMain: RunStatusResult = {
      contexts: [{ ...run({}).contexts[0]!, branch: 'main', checkedOut: 'feature/cart' }],
    };
    expect(statusBarView(connected, onMain).tooltip).toMatch(
      /^Run #41 of Acme on main \(feature\/cart has no run yet\)/,
    );
    expect(statusBarView(connected, run({})).tooltip).not.toMatch(/no run yet/);
  });
});

describe('Compare with…', () => {
  const at = (baseline: NonNullable<RunStatusResult['contexts'][number]['baseline']>): RunStatusResult => ({
    contexts: [{ ...run({}).contexts[0]!, branch: 'main', checkedOut: 'feature/cart', baseline }],
  });

  test('offers the ladder, the default branch and the branches with runs, a run by id and the local runs', () => {
    const picks = baselinePicks({ ...run({}).contexts[0]!, branches: ['main', 'feature/x'] });
    expect(picks.map((p) => [p.label, p.description])).toEqual([
      ['CI on the checked-out branch, else main (default)', 'current'],
      ['main', 'default branch'],
      ['feature/x', ''],
      ['A run by id…', ''],
      ['My local runs only', ''],
    ]);
    expect(picks.map((p) => p.choice)).toEqual([
      { kind: 'ladder' },
      { kind: 'branch', branch: 'main' },
      { kind: 'branch', branch: 'feature/x' },
      'run-by-id',
      { kind: 'local' },
    ]);
  });

  test('marks the choice in force, and keeps a chosen branch the list no longer names', () => {
    const picks = baselinePicks({
      ...run({}).contexts[0]!,
      branches: ['main'],
      baseline: { choice: { kind: 'branch', branch: 'release' }, label: 'release (no run)' },
    });
    expect(picks.map((p) => [p.label, p.description])).toEqual([
      ['CI on the checked-out branch, else main (default)', ''],
      ['main', 'default branch'],
      ['release', 'current'],
      ['A run by id…', ''],
      ['My local runs only', ''],
    ]);
    const byId = baselinePicks({
      ...run({}).contexts[0]!,
      baseline: { choice: { kind: 'run', runId: 118 }, label: 'CI run #118 on main' },
    });
    expect(byId[0]!.label).toBe('CI on the checked-out branch, else the default branch (default)');
    expect(byId.find((p) => p.choice === 'run-by-id')!.description).toBe('current: run #118');
  });

  test('keeps a choice per root, the ladder as none', () => {
    const kept = withBaseline({ '/a': { kind: 'local' } }, '/b', { kind: 'run', runId: 118 });
    expect(kept).toEqual({ '/a': { kind: 'local' }, '/b': { kind: 'run', runId: 118 } });
    expect(withBaseline(kept, '/a', { kind: 'ladder' })).toEqual({ '/b': { kind: 'run', runId: 118 } });
  });

  test('the tooltip names the baseline, and a chosen branch is not a fallback', () => {
    const view = statusBarView(
      connected,
      at({ choice: { kind: 'branch', branch: 'main' }, label: 'CI run #41 on main' }),
    );
    expect(view.tooltip).toMatch(/^Run #41 of Acme on main: 118 passed.*\n\nBaseline: CI run #41 on main\n\n/);
    expect(view.tooltip).not.toMatch(/no run yet/);
    expect(view.tooltip).toContain('[Compare with…](command:piwi.compareWith)');
  });

  test('a choice with no run says so', () => {
    const none: RunStatusResult = {
      contexts: [
        {
          root: '/w',
          branch: 'release',
          failures: 0,
          run: null,
          baseline: { choice: { kind: 'branch', branch: 'release' }, label: 'release (no run)' },
        },
      ],
    };
    expect(statusBarView(connected, none)).toMatchObject({
      text: '$(piwi-mark) Piwi: no run',
      tooltip: expect.stringContaining('No run of Acme on release yet\n\nBaseline: release (no run)'),
    });
  });

  test('the local runs alone count their failures', () => {
    const local: RunStatusResult = {
      contexts: [
        {
          root: '/w',
          branch: 'main',
          failures: 2,
          failingTests: 1,
          alarm: true,
          overlays: 2,
          run: null,
          baseline: { choice: { kind: 'local' }, label: 'your local runs only' },
        },
      ],
    };
    expect(statusBarView(connected, local)).toMatchObject({
      text: '$(error) Piwi: 1 failing',
      tooltip: expect.stringMatching(/^2 local runs of Acme on main, 1 test failing\n\nBaseline: your local runs only/),
      error: true,
    });
  });
});

describe('a notice of the service', () => {
  test('offers Don’t Show Again when the service may send it again, and stays hidden once its kind is', () => {
    expect(noticeShown({ message: 'the [locator](command:x) it saw' }, [])).toEqual({
      text: 'Piwi: the [locator] (command:x) it saw',
      actions: [],
    });
    const again = { message: 'Run #77 is shared live.', key: 'window-shared' as const };
    expect(noticeShown(again, ['reporter-missing'])).toEqual({
      text: 'Piwi: Run #77 is shared live.',
      actions: [DONT_SHOW_AGAIN],
    });
    expect(noticeShown(again, ['window-shared'])).toBeNull();
    // A value written by hand that is no list hides nothing, and its strings alone count.
    expect(noticeShown(again, 'window-shared')).not.toBeNull();
    expect(noticeShown(again, [42, 'window-shared'])).toBeNull();
  });

  test('adds a kind to the hidden messages once, keeping what was there', () => {
    expect(withHiddenMessage(undefined, 'window-shared')).toEqual(['window-shared']);
    expect(withHiddenMessage(['reporter-missing'], 'window-shared')).toEqual(['reporter-missing', 'window-shared']);
    expect(withHiddenMessage(['window-shared'], 'window-shared')).toBeNull();
    expect(withHiddenMessage('reporter-missing', 'window-shared')).toEqual(['window-shared']);
  });

  test('can be hidden by every kind the service names, in the settings', () => {
    const setting = manifestSetting('piwi.hiddenMessages') as {
      items: { enum: string[]; enumDescriptions: string[] };
      scope: string;
    };
    expect(setting.items.enum).toEqual([...NOTICE_KEYS]);
    expect(setting.items.enumDescriptions).toHaveLength(NOTICE_KEYS.length);
    expect(setting.scope).toBe('application');
  });
});

describe('desktopJobNotice', () => {
  const update = (patch: Partial<DesktopJobUpdate>): DesktopJobUpdate => ({
    jobId: 'f00d',
    kind: 'bisect',
    status: 'done',
    message: 'The bisect names c1c1c1c as the first bad commit.',
    share: null,
    ...patch,
  });

  test('offers the share button on a verdict that can be shared', () => {
    expect(desktopJobNotice(update({ share: { label: 'Share on piwi.example.com' } }))).toEqual({
      severity: 'information',
      text: 'Piwi: The bisect names c1c1c1c as the first bad commit.',
      actions: ['Share on piwi.example.com'],
    });
  });

  test('warns when the job ended without a verdict', () => {
    expect(desktopJobNotice(update({ status: 'declined', message: 'Declined.' })).severity).toBe('warning');
    expect(desktopJobNotice(update({ message: 'The desktop app could not bisect "t": npm ci failed' })).severity).toBe(
      'warning',
    );
    expect(desktopJobNotice(update({ status: 'running', message: 'Bisecting.' }))).toMatchObject({
      severity: 'information',
      actions: [],
    });
  });

  test("offers to share a Flake Lab run's results, and warns when the lab could not run", () => {
    const lab = { kind: 'flake-lab' as const, share: { label: 'Share on piwi.example.com' } };
    expect(desktopJobNotice(update({ ...lab, message: 'Flake Lab reproduced "t" at b0b0b0b.' }))).toEqual({
      severity: 'information',
      text: 'Piwi: Flake Lab reproduced "t" at b0b0b0b.',
      actions: ['Share on piwi.example.com'],
    });
    expect(
      desktopJobNotice(
        update({ kind: 'flake-lab', message: 'The desktop app could not run Flake Lab on "t": npm ci failed' }),
      ).severity,
    ).toBe('warning');
  });
});

const at = (line: number, character: number) => ({ line, character });
const span = (startLine: number, startCharacter: number, endLine: number, endCharacter: number): TextSpan => ({
  start: at(startLine, startCharacter),
  end: at(endLine, endCharacter),
});
const change = (range: TextSpan, text: string): TextChange => ({ range, text });
/** The service's edit inserting `newText` at the start of `line`. */
const insert = (line: number, newText: string): FileEdit => ({ range: span(line, 0, line, 0), newText });

/** Applies changes made in one edit to a text, as the editor does: at the same position, in the order given. */
function applied(text: string, changes: TextChange[]): string {
  const lines = text.split('\n');
  const offset = (p: { line: number; character: number }) =>
    lines.slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.character;
  return changes
    .map((c, i) => ({ c, i, start: offset(c.range.start), end: offset(c.range.end) }))
    .sort((a, b) => b.start - a.start || b.i - a.i)
    .reduce((out, { c, start, end }) => out.slice(0, start) + c.text + out.slice(end), text);
}

describe('the recorded block', () => {
  test('is the update’s code with every non-empty line indented', () => {
    expect(recordedBlockText("await page.goto('/');\n\nawait page.reload();", '    ')).toBe(
      "    await page.goto('/');\n\n    await page.reload();",
    );
    expect(recordedBlockText('', '  ')).toBe('');
  });

  test('starts at the line its placement names', () => {
    expect(placedBlock({ line: 4, newLine: true, indent: '  ' })).toEqual({ range: span(4, 0, 4, 0), first: 'insert' });
    expect(placedBlock({ line: 2, newLine: false, indent: '' })).toEqual({ range: span(2, 0, 2, 0), first: 'replace' });
  });
});

describe('following the recorded block', () => {
  // Lines 3 to 5, the last one 30 characters long.
  const block = span(3, 0, 5, 30);

  test('lines added or removed above move it', () => {
    expect(followBlock(block, change(span(1, 4, 1, 4), 'x'))).toEqual({ where: 'above', block });
    expect(followBlock(block, change(span(1, 0, 1, 0), 'one\ntwo\n'))).toEqual({
      where: 'above',
      block: span(5, 0, 7, 30),
    });
    // Enter at the end of the line above, and a line deleted with its line break.
    expect(followBlock(block, change(span(2, 12, 2, 12), '\n  ')).block).toEqual(span(4, 0, 6, 30));
    expect(followBlock(block, change(span(2, 0, 3, 0), ''))).toEqual({ where: 'above', block: span(2, 0, 4, 30) });
    // A line pasted at the start of the block's first line goes above it.
    expect(followBlock(block, change(span(3, 0, 3, 0), "await page.goto('/');\n"))).toEqual({
      where: 'above',
      block: span(4, 0, 6, 30),
    });
  });

  test('changes below leave it, Enter at the end of its last line included', () => {
    expect(followBlock(block, change(span(6, 0, 6, 0), 'x'))).toEqual({ where: 'below', block });
    expect(followBlock(block, change(span(5, 30, 5, 30), '\n  '))).toEqual({ where: 'below', block });
    expect(followBlock(block, change(span(5, 30, 5, 30), '\r\n  '))).toEqual({ where: 'below', block });
  });

  test('typing inside it changes it', () => {
    expect(followBlock(block, change(span(4, 6, 4, 6), 'abc'))).toEqual({ where: 'inside', block });
    expect(followBlock(block, change(span(4, 6, 4, 6), 'a\nb')).block).toEqual(span(3, 0, 6, 30));
    expect(followBlock(block, change(span(5, 30, 5, 30), ';'))).toEqual({ where: 'inside', block: span(3, 0, 5, 31) });
    expect(followBlock(block, change(span(3, 0, 3, 0), ' '))).toEqual({ where: 'inside', block: span(3, 0, 5, 30) });
  });

  test('an edit across one of its edges takes in what it wrote', () => {
    // Backspace at the start of its first line joins it to the line above.
    expect(followBlock(block, change(span(2, 9, 3, 0), ''))).toEqual({ where: 'inside', block: span(2, 9, 4, 30) });
    // Delete at the end of its last line joins the next line to it.
    expect(followBlock(block, change(span(5, 30, 6, 0), ''))).toEqual({ where: 'inside', block: span(3, 0, 5, 30) });
    expect(followBlock(block, change(span(1, 0, 4, 2), 'x'))).toEqual({ where: 'inside', block: span(1, 0, 2, 30) });
    // The whole block deleted, with its last line break: nothing left of it but its place.
    expect(followBlock(block, change(span(3, 0, 6, 0), ''))).toEqual({ where: 'inside', block: span(3, 0, 3, 0) });
  });
});

describe('a recorded line’s warning', () => {
  const step = {
    locators: ["getByTestId('pay')", "getByRole('button', { name: 'Pay' })", "locator('form > button.btn-3')"],
    chosen: 2,
  };
  const written = "locator('form > button.btn-3')";

  test('offers each other verified locator of its step, best first, in place of the written one', () => {
    const line = `    await page.${written}.click();`;
    const start = line.indexOf(written);
    const end = start + written.length;
    expect(locatorChoices(line, step)).toEqual([
      { title: "Piwi: use getByTestId('pay')", locator: "getByTestId('pay')", start, end },
      {
        title: "Piwi: use getByRole('button', { name: 'Pay' })",
        locator: "getByRole('button', { name: 'Pay' })",
        start,
        end,
      },
    ]);
  });

  test('finds the written locator after any page expression and inside a call', () => {
    expect(locatorChoices(`await adminPage.${written}.click();`, step)).toHaveLength(2);
    expect(locatorChoices(`await this.page.${written}.fill(process.env.E2E_PASSWORD ?? '');`, step)).toHaveLength(2);
    expect(locatorChoices(`await expect(page.${written}).toBeVisible();`, step)[0]).toMatchObject({
      start: 18,
      end: 48,
    });
  });

  test('offers nothing for a single locator, none written, or one not on the line exactly once', () => {
    const line = `await page.${written}.click();`;
    expect(locatorChoices(line, { locators: [written], chosen: 0 })).toEqual([]);
    expect(locatorChoices(line, { ...step, chosen: null })).toEqual([]);
    expect(locatorChoices('await cartPage.pay();', step)).toEqual([]);
    expect(locatorChoices(`await page.${written}.dragTo(page.${written});`, step)).toEqual([]);
    expect(locatorChoices("await page.locator('form > button.btn-4').click();", step)).toEqual([]);
  });

  test('goes once its line is edited in place; an edit that adds or removes a line edits none in place', () => {
    expect(editedLine(change(span(4, 12, 4, 42), "getByTestId('pay')"))).toBe(4);
    expect(editedLine(change(span(4, 12, 4, 12), 'x'))).toBe(4);
    expect(editedLine(change(span(4, 12, 5, 0), ''))).toBeNull();
    expect(editedLine(change(span(4, 12, 4, 12), '\n  '))).toBeNull();
  });
});

describe('where a recording writes', () => {
  test('outside every test, function and class, a new test; anywhere else, the steps there', () => {
    expect(recordInto('test')).toBe('steps');
    expect(recordInto('function')).toBe('steps');
    expect(recordInto('class')).toBe('steps');
    expect(recordInto('file')).toBe('test');
  });
});

describe('writing the recorded block', () => {
  const spec = [
    "import { test } from '@playwright/test';",
    '',
    "test('pays', async ({ page }) => {",
    "  await page.goto('/cart');",
    '});',
    '',
  ];
  const text = spec.join('\n');
  const steps = recordedBlockText(
    "await page.getByRole('button', { name: 'Pay' }).click();\nawait page.reload();",
    '  ',
  );

  test('the first write puts the block on a new line where the placement says', () => {
    const write = writeBlock(spec, placedBlock({ line: 4, newLine: true, indent: '  ' }), steps, null);
    expect(write.block).toEqual(span(4, 0, 5, 22));
    expect(applied(text, write.changes).split('\n')).toEqual([
      "import { test } from '@playwright/test';",
      '',
      "test('pays', async ({ page }) => {",
      "  await page.goto('/cart');",
      "  await page.getByRole('button', { name: 'Pay' }).click();",
      '  await page.reload();',
      '});',
      '',
    ]);
  });

  test('or in place of the blank line it names, unless something was typed there since', () => {
    const lines = ['a', '   ', 'b'];
    const write = writeBlock(lines, placedBlock({ line: 1, newLine: false, indent: '' }), 'one\ntwo', null);
    expect(applied(lines.join('\n'), write.changes)).toBe('a\none\ntwo\nb');
    expect(write.block).toEqual(span(1, 0, 2, 3));
    const typed = ['a', 'typed', 'b'];
    const kept = writeBlock(typed, placedBlock({ line: 1, newLine: false, indent: '' }), 'one', null);
    expect(applied(typed.join('\n'), kept.changes)).toBe('a\none\ntyped\nb');
  });

  test('a placement past the last line goes after it', () => {
    const write = writeBlock(['a', 'b'], placedBlock({ line: 2, newLine: true, indent: '' }), 'c', null);
    expect(applied('a\nb', write.changes)).toBe('a\nb\nc');
    expect(write.block).toEqual(span(2, 0, 2, 1));
  });

  test('later writes replace the block, and the service’s import edit goes in the same edit', () => {
    const lines = [...spec.slice(0, 4), ...steps.split('\n'), ...spec.slice(4)];
    const block: RecordedBlock = { range: span(4, 0, 5, 22), first: null };
    const next = recordedBlockText('const cartPage = new CartPage(page);\nawait cartPage.pay();', '  ');
    const write = writeBlock(lines, block, next, insert(1, "import { CartPage } from './pages/cart.page';\n"));
    expect(applied(lines.join('\n'), write.changes).split('\n')).toEqual([
      "import { test } from '@playwright/test';",
      "import { CartPage } from './pages/cart.page';",
      '',
      "test('pays', async ({ page }) => {",
      "  await page.goto('/cart');",
      '  const cartPage = new CartPage(page);',
      '  await cartPage.pay();',
      '});',
      '',
    ]);
    expect(write.block).toEqual(span(5, 0, 6, 23));
  });

  test('a whole file holds its imports itself', () => {
    const file = "import { test } from '@playwright/test';\nimport { CartPage } from './pages/cart.page';\n\ntest();";
    const write = writeBlock([''], placedBlock({ line: 0, newLine: false, indent: '' }), file, null);
    expect(write.changes).toEqual([change(span(0, 0, 0, 0), file)]);
    expect(write.block).toEqual(span(0, 0, 3, 7));
  });

  test('the block keeps lines of its own when an edit left other code on its first or last line', () => {
    const lines = ['before();', 'x = 1; old();', 'after();'];
    const block: RecordedBlock = { range: span(1, 7, 1, 13), first: null };
    const write = writeBlock(lines, block, 'one();', null);
    expect(applied(lines.join('\n'), write.changes)).toBe('before();\nx = 1; \none();\nafter();');
    expect(write.block).toEqual(span(2, 0, 2, 6));
    const emptied: RecordedBlock = { range: span(1, 0, 1, 0), first: null };
    expect(applied('a\nb', writeBlock(['a', 'b'], emptied, 'one', null).changes)).toBe('a\none\nb');
  });

  test('through a recording: written, moved by an edit above, then written again in its new place', () => {
    let lines = spec;
    let block = placedBlock({ line: 4, newLine: true, indent: '  ' });
    const first = writeBlock(lines, block, recordedBlockText('await page.reload();', '  '), null);
    lines = applied(lines.join('\n'), first.changes).split('\n');
    block = { range: first.block, first: null };
    const above = change(span(1, 0, 1, 0), '// the cart\n');
    lines = applied(lines.join('\n'), [above]).split('\n');
    block = { ...block, range: followBlock(block.range, above).block };
    const second = writeBlock(lines, block, steps, null);
    expect(applied(lines.join('\n'), second.changes).split('\n')).toEqual([
      "import { test } from '@playwright/test';",
      '// the cart',
      '',
      "test('pays', async ({ page }) => {",
      "  await page.goto('/cart');",
      "  await page.getByRole('button', { name: 'Pay' }).click();",
      '  await page.reload();',
      '});',
      '',
    ]);
  });
});

describe('the import edit of an update', () => {
  const spec = ["import { test } from '@playwright/test';", '', "test('pays', async ({ page }) => {", '', '});'];

  test('on the first write, at the line the block goes on, goes above the block', () => {
    const write = writeBlock(
      spec,
      placedBlock({ line: 1, newLine: true, indent: '' }),
      'x();',
      insert(1, 'import a;\n'),
    );
    expect(applied(spec.join('\n'), write.changes).split('\n')).toEqual([
      "import { test } from '@playwright/test';",
      'import a;',
      'x();',
      '',
      "test('pays', async ({ page }) => {",
      '',
      '});',
    ]);
    expect(write.block).toEqual(span(2, 0, 2, 4));
  });

  test('inside the range the block replaces, it is left out', () => {
    const lines = ['a', '  one();', '  two();', 'b'];
    const block: RecordedBlock = { range: span(1, 0, 2, 8), first: null };
    const write = writeBlock(lines, block, '  three();', insert(2, 'import a;\n'));
    expect(write.changes).toHaveLength(1);
    expect(importChange(null)).toBeNull();
  });

  test('a write made again follows it through the changes made meanwhile', () => {
    const edit = insert(1, 'import a;\n');
    expect(followEdit(edit, [change(span(0, 0, 0, 0), '// head\n')]).range).toEqual(span(2, 0, 2, 0));
    expect(followEdit(edit, [change(span(3, 0, 3, 0), 'x();\n')]).range).toEqual(span(1, 0, 1, 0));
  });
});

describe('the recording’s controls', () => {
  test('say its state and step count, with Stop and Pause or Resume', () => {
    expect(recordingView('recording', 6, false, 'checkout.spec.ts')).toEqual({
      title: '$(record) Recording · 6 steps',
      actions: [
        { title: 'Stop', command: 'piwi.stopRecording' },
        { title: 'Pause', command: 'piwi.pauseRecording' },
      ],
      status: '$(record) Piwi: recording · 6 steps',
      tooltip: 'Recording into checkout.spec.ts. Click for Stop recording and Pause.',
    });
    expect(recordingView('paused', 1, false, 'a.spec.ts')).toMatchObject({
      title: '$(circle-large-outline) Paused · 1 step',
      actions: [
        { title: 'Stop', command: 'piwi.stopRecording' },
        { title: 'Resume', command: 'piwi.resumeRecording' },
      ],
    });
    expect(recordingView('starting', 0, false, 'a.spec.ts').actions).toEqual([
      { title: 'Stop', command: 'piwi.stopRecording' },
    ]);
  });

  test('an edit in the block pauses it, with Resume and Keep my edits', () => {
    expect(recordingView('recording', 2, true, 'a.spec.ts')).toMatchObject({
      title: '$(circle-large-outline) Paused while you edit · 2 steps',
      actions: [
        { title: 'Resume', command: 'piwi.resumeRecording' },
        { title: 'Keep my edits', command: 'piwi.stopRecording' },
      ],
    });
  });

  test('once stopped, a notification counts the steps and the warnings', () => {
    const step = { words: 'Click Pay', line: 0, locators: [], chosen: null };
    const warning = { step: 0, line: 0, message: 'Brittle locator' };
    expect(
      recordingSummary({ steps: [step, step], warnings: [warning], message: null }, false, 'checkout.spec.ts'),
    ).toBe('Piwi: recorded 2 steps into checkout.spec.ts, 1 warning to check.');
    expect(
      recordingSummary({ steps: [step], warnings: [], message: 'The browser was closed' }, false, 'checkout.spec.ts'),
    ).toBe('Piwi: The browser was closed. Recorded 1 step into checkout.spec.ts.');
    expect(recordingSummary({ steps: [step], warnings: [], message: null }, true, 'checkout.spec.ts')).toBe(
      'Piwi: recording stopped. The recorded block keeps your edits.',
    );
    expect(recordingSummary({ steps: [], warnings: [], message: null }, false, 'checkout.spec.ts')).toBe(
      'Piwi: nothing was recorded into checkout.spec.ts.',
    );
  });
});

describe('the test at a line', () => {
  const uri = 'file:///w/tests/checkout.spec.ts';
  const known: TestAtResult = {
    test: { id: 7, title: 'pays', file: 'tests/checkout.spec.ts', status: 'passed', url: 'http://piwi/test-cases/7' },
    spec: { uri, testIds: [7], location: 'tests/checkout.spec.ts' },
    location: 'tests/checkout.spec.ts:3',
  };
  const recorded: TestAtResult = { test: null, spec: null, location: 'tests/checkout.spec.ts:12' };

  test('runs by its id when Piwi knows it, else by its location', () => {
    expect(testAtRun(uri, known)).toEqual({ uri, testIds: [7] });
    expect(testAtRun(uri, recorded)).toEqual({ uri, testIds: [], locations: ['tests/checkout.spec.ts:12'] });
  });

  test('runs by its location several times to verify it', () => {
    expect(testAtRun(uri, known, 3)).toEqual({ uri, testIds: [], locations: ['tests/checkout.spec.ts:3'], repeat: 3 });
  });

  test('runs nothing outside every test, or by an id alone to verify', () => {
    expect(testAtRun(uri, { test: null, spec: null, location: null })).toBeNull();
    expect(testAtRun(uri, null)).toBeNull();
    // Without a location.
    expect(testAtRun(uri, { test: known.test, spec: known.spec })).toEqual({ uri, testIds: [7] });
    expect(testAtRun(uri, { test: known.test, spec: known.spec }, 3)).toBeNull();
  });

  test('is the line a command names, else none: the file a context menu passes is not one', () => {
    expect(testLineArg({ uri, line: 11 })).toEqual({ uri, line: 11 });
    expect(testLineArg({ scheme: 'file', path: '/w/tests/checkout.spec.ts' })).toBeNull();
    expect(testLineArg({ uri, line: -1 })).toBeNull();
    expect(testLineArg(undefined)).toBeNull();
  });
});

describe('the failures view', () => {
  const now = Date.parse('2026-09-27T10:04:00.000Z');
  const base = { url: 'http://piwi/test-run-cases/1', hasTrace: false, isNew: false } as const;
  const failing = {
    ...base,
    uri: 'file:///w/tests/login.spec.ts',
    line: 41,
    title: 'logs in',
    headline: "getByRole('button') was not visible",
    executionId: 1,
    runId: 120,
    source: 'ci' as const,
    state: 'failing' as const,
    root: '/w/apps/shop',
    testCaseId: 7,
  };
  const leaf = (over: Partial<FailureTreeNode>): FailureTreeNode => ({
    key: 'failure:1',
    kind: 'failure',
    label: 'logs in',
    description: 'tests/login.spec.ts:42 · chromium · new',
    tooltip: ['logs in', "getByRole('button') was not visible", 'run #120', 'Owner: @team_auth'],
    note: null,
    icon: 'failing',
    expanded: false,
    url: 'http://piwi/test-run-cases/1',
    executionId: 1,
    children: [],
    ...over,
  });
  const result: FailuresResult = {
    items: [failing, { ...failing, executionId: 3, title: 'pays', state: 'edited', source: 'own', runId: 124 }],
    grouping: 'file',
    runLabel: 'Run #120 · CI · feature/x · 2 failing',
    failing: 2,
    rerun: [{ uri: failing.uri, root: '/w/apps/shop', testIds: [7] }],
    tree: [
      {
        key: 'run',
        kind: 'run',
        label: 'Run #120 · CI · feature/x · 2 failing',
        description: '',
        startTime: '2026-09-27T10:00:00.000Z',
        tooltip: [
          'Baseline: CI run #120 on feature/x',
          'Run #120 of feature/x: 6 passed, 3 failed, 0 flaky, 0 skipped',
        ],
        icon: 'run',
        expanded: true,
        url: 'http://piwi/test-runs/120',
        children: [
          {
            key: 'runs',
            kind: 'runs',
            label: 'Your runs since',
            description: '1 run',
            tooltip: ['The runs of feature/x since run #120, laid over it test by test'],
            icon: 'history',
            expanded: false,
            url: null,
            children: [
              {
                key: 'overlay:124',
                kind: 'overlay',
                label: '#124 · your run · 1 passed, 1 failed',
                description: '',
                startTime: '2026-09-27T10:02:00.000Z',
                tooltip: ['Run #124, your run: 1 passed, 1 failed of 2'],
                icon: 'failed',
                expanded: false,
                url: 'http://piwi/test-runs/124',
                children: [],
              },
            ],
          },
          {
            key: 'group:file:tests/login.spec.ts',
            kind: 'group',
            label: 'tests/login.spec.ts',
            description: '2 failing',
            tooltip: ['tests/login.spec.ts'],
            icon: 'file',
            expanded: true,
            url: null,
            children: [
              leaf({}),
              leaf({
                key: 'failure:3',
                label: 'pays',
                icon: 'edited',
                executionId: 3,
                note: 'edited since your run #124',
              }),
            ],
          },
        ],
      },
    ],
  };

  test('draws the service’s tree: ages after the descriptions, codicons, and what opens each node', () => {
    const [root] = failureNodes(result, { now });
    expect(root).toMatchObject({
      key: 'run',
      kind: 'run',
      label: 'Run #120 · CI · feature/x · 2 failing',
      description: '4 min ago',
      icon: 'piwi-mark',
      state: 'expanded',
      url: 'http://piwi/test-runs/120',
    });
    const [runs, group] = root!.children;
    expect(runs).toMatchObject({ icon: 'history', state: 'collapsed', description: '1 run' });
    expect(runs!.children[0]).toMatchObject({
      label: '#124 · your run · 1 passed, 1 failed',
      description: '2 min ago',
      icon: 'error',
      state: 'none',
    });
    expect(group).toMatchObject({ icon: 'file', state: 'expanded', description: '2 failing' });
    const [first, edited] = group!.children;
    expect(first).toMatchObject({ kind: 'failure', icon: 'error', state: 'none', failure: failing });
    expect(edited).toMatchObject({ icon: 'edit', failure: { executionId: 3, state: 'edited' } });
  });

  test('a flaky test is drawn with the flaky mark and opens at its test(…) line', () => {
    const flaky = {
      ...result,
      tree: [
        {
          ...result.tree[0]!,
          children: [
            {
              key: 'flaky',
              kind: 'group' as const,
              label: 'Flaky in this run',
              description: '1 test',
              tooltip: ['The tests that passed in this run after an attempt failed'],
              icon: 'flaky' as const,
              expanded: false,
              url: null,
              children: [
                {
                  key: 'flaky:tests/cart.spec.ts\nadds\nchromium',
                  kind: 'flaky' as const,
                  label: 'adds',
                  description: 'tests/cart.spec.ts:3 · chromium · passed on retry 1',
                  tooltip: ['adds'],
                  icon: 'flaky' as const,
                  expanded: false,
                  url: 'http://piwi/test-run-cases/25',
                  uri: 'file:///w/tests/cart.spec.ts',
                  line: 2,
                  actions: [
                    {
                      title: 'Open its Flakiness tab',
                      command: 'piwi.openInDashboard' as const,
                      arguments: ['http://piwi/test-cases/2?tab=flakiness'],
                    },
                  ],
                  children: [],
                },
              ],
            },
          ],
        },
      ],
    };
    const group = failureNodes(flaky, { now })[0]!.children[0]!;
    expect(group).toMatchObject({ icon: 'mark:flaky', state: 'collapsed' });
    expect(group.children[0]).toMatchObject({
      kind: 'flaky',
      icon: 'mark:flaky',
      url: 'http://piwi/test-run-cases/25',
      place: { uri: 'file:///w/tests/cart.spec.ts', line: 2 },
      actions: [
        {
          title: 'Open its Flakiness tab',
          command: 'piwi.openInDashboard',
          arguments: ['http://piwi/test-cases/2?tab=flakiness'],
        },
      ],
    });
    expect(flakyTestsByRoot(flaky)).toEqual(new Map([['', 1]]));
    // With several configs, each config's group is counted under the folder its node names.
    const several = {
      ...flaky,
      tree: [{ ...flaky.tree[0]!, key: 'context:/w/apps/admin', root: '/w/apps/admin' }, flaky.tree[0]!],
    };
    expect(flakyTestsByRoot(several)).toEqual(
      new Map([
        ['/w/apps/admin', 1],
        ['', 1],
      ]),
    );
    expect([isFlakyGroup('flaky'), isFlakyGroup('/w/apps/admin\nflaky'), isFlakyGroup('flaky:t\nchromium')]).toEqual([
      true,
      true,
      false,
    ]);
  });

  test('a hover is the service’s lines as Markdown, a failure’s title in bold', () => {
    const [root] = failureNodes(result, { now });
    expect(root!.tooltip).toBe(
      'Baseline: CI run #120 on feature/x\n\nRun #120 of feature/x: 6 passed, 3 failed, 0 flaky, 0 skipped',
    );
    expect(root!.children[1]!.children[0]!.tooltip).toBe(
      "**logs in**\n\ngetByRole('button') was not visible\n\nrun #120\n\nOwner: @team\\_auth",
    );
  });

  test('while the editor’s own run is live, the run counts it', () => {
    const live: LiveRun = {
      runId: 125,
      status: 'running',
      done: 4,
      total: 9,
      failed: 1,
      startedAt: '2026-09-27T10:03:00.000Z',
      own: true,
    };
    const [root] = failureNodes(result, { now, live });
    expect(root!.description).toBe('running 4 of 9 · 1 failed');
    expect(root!.tooltip).toMatch(/\n\nYour run #125 is running: 4 of 9 · 1 failed$/);
    expect(failureNodes(result, { now, live: { ...live, own: false } })[0]!.description).toBe('4 min ago');
  });

  test('without a tree, nothing', () => {
    expect(failureNodes(null)).toEqual([]);
    expect(failureNodes({ ...result, tree: [] })).toEqual([]);
  });

  test('a Playwright config’s node: its folder and codicon, over its run, which alone counts the editor’s own run', () => {
    const live: LiveRun = {
      runId: 125,
      status: 'running',
      done: 4,
      total: 9,
      failed: 1,
      startedAt: '2026-09-27T10:03:00.000Z',
      own: true,
    };
    const run = result.tree[0]!;
    const config = (root: string, label: string, url: string): FailureTreeNode => ({
      key: `context:${root}`,
      kind: 'context',
      label,
      description: 'Shop · 2 failing',
      tooltip: [`Playwright config in ${root}`, 'Project: Shop'],
      icon: 'context',
      expanded: true,
      url,
      root,
      children: [{ ...run, key: `context:${root}/run`, url, root }],
    });
    const two: FailuresResult = {
      ...result,
      runLabel: null,
      tree: [
        config('/w/apps/shop', 'apps/shop', 'http://piwi/test-runs/120'),
        config('/w/apps/admin', 'apps/admin', 'http://piwi/test-runs/300'),
      ],
    };
    const [shop, admin] = failureNodes(two, { now, live, liveRoot: '/w/apps/admin' });
    expect(shop).toMatchObject({
      key: 'context:/w/apps/shop',
      kind: 'context',
      label: 'apps/shop',
      description: 'Shop · 2 failing',
      tooltip: 'Playwright config in /w/apps/shop\n\nProject: Shop',
      icon: 'root-folder',
      state: 'expanded',
      url: 'http://piwi/test-runs/120',
      root: '/w/apps/shop',
    });
    expect(shop!.children[0]).toMatchObject({ kind: 'run', root: '/w/apps/shop', description: '4 min ago' });
    expect(admin!.children[0]).toMatchObject({ root: '/w/apps/admin', description: 'running 4 of 9 · 1 failed' });
    // A run node that names no config: the editor's own run shows on it.
    expect(failureNodes(result, { now, live, liveRoot: '/w/apps/admin' })[0]!.description).toBe(
      'running 4 of 9 · 1 failed',
    );
  });

  test('Re-run the failing tests runs every config’s, or one config’s from its node', () => {
    const rerun = [
      { uri: 'file:///w/apps/shop/tests/a.spec.ts', root: '/w/apps/shop', testIds: [7] },
      { uri: 'file:///w/apps/admin/tests/b.spec.ts', root: '/w/apps/admin', testIds: [8] },
    ];
    expect(failingRuns({ ...result, rerun })).toEqual(rerun);
    expect(failingRuns({ ...result, rerun }, '/w/apps/admin')).toEqual([rerun[1]]);
    expect(failingRuns({ ...result, rerun }, '/w/apps/docs')).toEqual([]);
    expect(failingRuns(null)).toEqual([]);
  });

  test('Run with Piwi names the failure’s config', () => {
    expect(failureRunArgs({ ...failing, root: '/w/apps/admin', uri: 'file:///w/shared/pages/admin.ts' })).toEqual({
      uri: 'file:///w/shared/pages/admin.ts',
      root: '/w/apps/admin',
      testIds: [7],
    });
  });
});

describe('the verdict of a run started from the editor', () => {
  const ended: RunEnded = {
    root: '/w',
    runId: 124,
    origin: 'editor',
    url: 'http://piwi/test-runs/124',
    passed: 1,
    failed: 2,
    flaky: 0,
    skipped: 0,
    fixed: 1,
    stillFailing: ['login.spec.ts › logs in', 'checkout.spec.ts › pays'],
    newFailures: [],
    stillFailingCount: 2,
    newFailureCount: 0,
    verdict: {
      title: 'run #124',
      text: '1 of 3 CI failures fixed, 2 still failing (login.spec.ts › logs in, checkout.spec.ts › pays)',
      failing: true,
      always: false,
      actions: ['failures', 'dashboard', 'rerun'],
    },
  };
  const passing: RunEnded = {
    ...ended,
    verdict: {
      title: 'run #124',
      text: '1 of 1 CI failure fixed',
      failing: false,
      always: false,
      actions: ['failures', 'dashboard'],
    },
  };

  test('says the service’s words after the run, with its actions, then Settings', () => {
    expect(runVerdict(ended)).toEqual({
      severity: 'warning',
      text: 'Piwi: run #124 · 1 of 3 CI failures fixed, 2 still failing (login.spec.ts › logs in, checkout.spec.ts › pays)',
      actions: ['Open the failures', 'Open in dashboard', 'Re-run failing', 'Settings'],
    });
  });

  test('a run where nothing fails is an information, offering Only on failure', () => {
    expect(runVerdict(passing)).toEqual({
      severity: 'information',
      text: 'Piwi: run #124 · 1 of 1 CI failure fixed',
      actions: ['Open the failures', 'Open in dashboard', 'Only on failure', 'Settings'],
    });
    // A failing run is shown whatever the choice, so it offers none.
    expect(runVerdict(ended)?.actions).not.toContain('Only on failure');
  });

  test('the setting keeps it quiet: always, only when something fails, or never', () => {
    expect(runVerdict(passing, 'failures')).toBeNull();
    expect(runVerdict(ended, 'failures')).not.toBeNull();
    expect(runVerdict(ended, 'never')).toBeNull();
  });

  test('a verdict the service says always is said whatever the setting, with its actions alone', () => {
    const repeated: RunEnded = {
      ...ended,
      verdict: {
        title: 'run #124',
        text: 'Failed 1 of 3',
        failing: true,
        always: true,
        actions: ['failures', 'dashboard'],
      },
    };
    expect(runVerdict(repeated, 'never')).toEqual({
      severity: 'warning',
      text: 'Piwi: run #124 · Failed 1 of 3',
      actions: ['Open the failures', 'Open in dashboard'],
    });
  });

  test('a CI run of the branch is named by the service, and said only while the scope takes it', () => {
    const ci: RunEnded = {
      ...ended,
      origin: 'ci',
      branch: 'feature-x',
      runId: 130,
      verdict: { ...ended.verdict, title: 'CI run #130 on feature-x', text: '1 new failure (cart.spec.ts › adds)' },
    };
    expect(runVerdict(ci, 'failures', 'mineAndCi')?.text).toBe(
      'Piwi: CI run #130 on feature-x · 1 new failure (cart.spec.ts › adds)',
    );
    expect(runVerdict(ci, 'always', 'mine')).toBeNull();
    // The editor's own runs whatever the scope.
    expect(runVerdict(ended, 'always', 'mine')).not.toBeNull();
  });
});

describe('which runs pause at the breakpoints', () => {
  test('reads piwi.breakpoints, an older true or false as always or never, Debug with Piwi by default', () => {
    expect([undefined, 'debug', 'x', true, 'always', false, 'never'].map(breakpointsMode)).toEqual([
      'debug',
      'debug',
      'debug',
      'always',
      'always',
      'never',
      'never',
    ]);
  });

  test('a Debug with Piwi run takes them with debug, every run with always, none with never', () => {
    const plain = { uri: 'file:///a.spec.ts', testIds: [1] };
    const debugging = { ...plain, debugging: true };
    const failure = { ...plain, debug: { stop: { uri: plain.uri, line: 4 }, title: 'pays' } };
    expect([plain, debugging, failure].map((args) => runTakesBreakpoints('debug', args))).toEqual([false, true, true]);
    expect([plain, debugging].map((args) => runTakesBreakpoints('always', args))).toEqual([true, true]);
    expect(runTakesBreakpoints('always', { ...plain, repeat: 3 })).toBe(false);
    expect([plain, debugging].map((args) => runTakesBreakpoints('never', args))).toEqual([false, false]);
  });
});

describe('a test’s actions from its gutter', () => {
  const SECTIONS = { run: '', record: 'Record', evidence: 'Evidence', agent: 'Agent', lab: 'Flake Lab' } as const;
  const action = (group: TestAction['group'], title: string): TestAction => ({
    group,
    section: SECTIONS[group],
    title,
    command: { title, command: 'piwi.openInDashboard', arguments: [] },
  });

  test('act on a Testing item, the test of a message, a line number clicked, or a test line', () => {
    const item = { uri: { toString: () => 'file:///w/a.spec.ts' }, range: { start: { line: 4 } } };
    expect(testActionsAt(item)).toEqual({ uri: 'file:///w/a.spec.ts', line: 4 });
    expect(testActionsAt({ test: item, message: {} })).toEqual({ uri: 'file:///w/a.spec.ts', line: 4 });
    expect(testActionsAt({ uri: { toString: () => 'file:///w/a.spec.ts' }, lineNumber: 7 })).toEqual({
      uri: 'file:///w/a.spec.ts',
      line: 6,
    });
    expect(testActionsAt({ uri: 'file:///w/a.spec.ts', line: 2 })).toEqual({ uri: 'file:///w/a.spec.ts', line: 2 });
    expect(testActionsAt(undefined)).toBeNull();
    // A spec's or a describe block's item has no range: it names no test.
    expect(testActionsAt({ uri: { toString: () => 'file:///w/a.spec.ts' }, range: undefined })).toBeNull();
  });

  test('are the test’s whose call is at the line, or whose body holds it', () => {
    const actions = [action('run', 'Run with Piwi')];
    const summary = {
      file: null,
      lines: [
        { line: 2, title: 'flaky 18%' },
        { line: 2, title: 'passed', status: 'passed' as const, endLine: 6, actions },
      ],
    };
    expect(testLineAt(summary, 2)?.title).toBe('passed');
    expect(testLineAt(summary, 5)?.title).toBe('passed');
    expect(testLineAt(summary, 9)).toBeNull();
  });

  test('list each group after a separator with the service’s words, none before the first whatever its group', () => {
    expect(testActionPicks([action('evidence', 'Open in dashboard')])).toEqual([
      { action: action('evidence', 'Open in dashboard') },
    ]);
    const picks = testActionPicks([
      action('run', 'Run with Piwi'),
      action('run', 'Verify ×3 with Piwi'),
      action('evidence', 'Open the trace'),
      action('agent', 'Copy context for agent'),
      action('lab', 'Reproduce this flake'),
    ]);
    expect(picks.map((p) => ('separator' in p ? `— ${p.separator}` : p.action.title))).toEqual([
      'Run with Piwi',
      'Verify ×3 with Piwi',
      '— Evidence',
      'Open the trace',
      '— Agent',
      'Copy context for agent',
      '— Flake Lab',
      'Reproduce this flake',
    ]);
  });
});

describe('a locator picked at a breakpoint', () => {
  const at = { file: 'tests/login.spec.ts', line: 42 };

  test('says where it went', () => {
    expect(pickNotice(at, 'replaced')).toBe('Piwi: the picked locator replaced the one at line 42 of login.spec.ts.');
    expect(pickNotice(at, 'no-locator')).toBe(
      'Piwi: the picked locator was inserted at the cursor: line 42 of login.spec.ts holds no locator anymore.',
    );
    expect(pickNotice(at, 'no-file')).toBe(
      'Piwi: the picked locator was inserted at the cursor: tests/login.spec.ts is not in this workspace.',
    );
  });
});

describe('calls coalesced into one', () => {
  test('the calls made before the scheduled run join it, and a call after it schedules the next', () => {
    const runs: Array<() => void> = [];
    let drawn = 0;
    const draw = coalesced(
      () => drawn++,
      (run) => runs.push(run),
    );
    draw();
    draw();
    draw();
    expect(runs).toHaveLength(1);
    expect(drawn).toBe(0);
    runs[0]();
    expect(drawn).toBe(1);
    draw();
    expect(runs).toHaveLength(2);
    runs[1]();
    expect(drawn).toBe(2);
  });
});

describe('the environment the editor service starts with', () => {
  const env = { PATH: '/usr/bin', NODE_EXTRA_CA_CERTS: '/etc/ssl/corp.pem' };

  test('is the editor’s, its proxy variables included', () => {
    expect(serviceEnvironment({}, { ...env, https_proxy: 'http://shell:3128' })).toEqual({
      ...env,
      https_proxy: 'http://shell:3128',
    });
    expect(serviceEnvironment({ proxy: ' ', noProxy: [], proxyStrictSSL: true }, env)).toEqual(env);
  });

  test('the editor’s proxy replaces the environment’s, for http and https alike', () => {
    const shell = { ...env, https_proxy: 'http://shell:3128', http_proxy: 'http://shell:3128' };
    expect(serviceEnvironment({ proxy: ' http://proxy.corp:3128 ' }, shell)).toEqual({
      ...env,
      HTTPS_PROXY: 'http://proxy.corp:3128',
      HTTP_PROXY: 'http://proxy.corp:3128',
    });
  });

  test('a Basic authorization goes in the proxy’s URL as its credentials, encoded', () => {
    const basic = `Basic ${Buffer.from('ann:p@ss:w0rd').toString('base64')}`;
    const made = serviceEnvironment({ proxy: 'http://proxy.corp:3128', proxyAuthorization: basic }, {});
    expect(made.HTTPS_PROXY).toBe('http://ann:p%40ss%3Aw0rd@proxy.corp:3128/');
    expect(made.HTTP_PROXY).toBe(made.HTTPS_PROXY);
  });

  test('another authorization, or a URL with credentials of its own, leaves the URL as given', () => {
    const basic = `Basic ${Buffer.from('ann:secret').toString('base64')}`;
    const negotiate = { proxy: 'http://proxy.corp:3128', proxyAuthorization: 'Negotiate YIIBxg==' };
    expect(serviceEnvironment(negotiate, {}).HTTPS_PROXY).toBe('http://proxy.corp:3128');
    const own = { proxy: 'http://bob:pw@proxy.corp:3128', proxyAuthorization: basic };
    expect(serviceEnvironment(own, {}).HTTPS_PROXY).toBe('http://bob:pw@proxy.corp:3128');
  });

  test('names the hosts reached without the proxy, and leaves certificates unverified only when asked', () => {
    const made = serviceEnvironment(
      { proxy: 'http://proxy.corp:3128', noProxy: [' localhost', '.corp', ''], proxyStrictSSL: false },
      { ...env, no_proxy: 'shell' },
    );
    expect(made.NO_PROXY).toBe('localhost,.corp');
    expect(made.no_proxy).toBeUndefined();
    expect(made.NODE_TLS_REJECT_UNAUTHORIZED).toBe('0');
    expect(serviceEnvironment({ proxyStrictSSL: true }, env).NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined();
  });
});

describe('the task a test run is', () => {
  test('is named after its command, cut when long', () => {
    expect(runTaskName(['tests/login.spec.ts:12'])).toBe('playwright test tests/login.spec.ts:12');
    expect(runTaskName([])).toBe('playwright test');
    // A command whose arguments the service did not give is named by its command: a chain whole, any other up to its
    // first option.
    expect(runTaskName([], 'npx @piwitests/reporter flake 12 --server-url http://127.0.0.1:3000')).toBe(
      'piwi flake 12',
    );
    expect(runTaskName([], 'npx @piwitests/reporter flake verify 12')).toBe('piwi flake verify 12');
    expect(
      runTaskName([], 'npx playwright test a.spec.ts --project=x && npx playwright test b.spec.ts --project=y'),
    ).toBe('playwright test a.spec.ts --project=x && playwright test b.spec.ts --project=y');
    expect(runTaskName([], 'npx playwright test')).toBe('playwright test');
    const long = runTaskName(['--grep', 'x'.repeat(200)]);
    expect(long).toHaveLength(80);
    expect(long.endsWith('…')).toBe(true);
    // The run's name the service gave comes first, cut as long.
    expect(runTaskName(['tests/login.spec.ts:12'], undefined, 'login.spec.ts:12')).toBe('login.spec.ts:12');
    expect(runTaskName([], undefined, 'y'.repeat(200))).toHaveLength(80);
  });
});

describe('an open link from the dashboard', () => {
  test('names the file, its 1-based line and column, and the folder it is relative to', () => {
    expect(openLink('file=tests/a b+c&d.spec.ts&line=12&column=5&root=/work/shop')).toEqual({
      file: 'tests/a b+c&d.spec.ts',
      line: 12,
      column: 5,
      root: '/work/shop',
    });
    expect(openLink('file=tests/a.spec.ts&line=0&column=x')).toEqual({
      file: 'tests/a.spec.ts',
      line: 1,
      column: 1,
      root: null,
    });
    expect(openLink('line=3')).toBeNull();
    expect(openLink('')).toBeNull();
  });

  const folder = path.resolve('/work/shop');
  const e2e = path.join(folder, 'e2e');
  const other = path.resolve('/work/other');
  const files = new Set([
    path.join(e2e, 'tests', 'login.spec.ts'),
    path.join(folder, 'package.json'),
    path.join(folder, 'apps', 'web', 'tests', 'cart.spec.ts'),
    path.join(other, 'tests', 'secret.spec.ts'),
  ]);
  const exists = (file: string) => files.has(file);
  const places = { workspaceFolders: [folder], configRoots: [e2e] };
  const resolve = (file: string, root: string | null = null) => resolveOpenFile({ file, root }, places, exists);

  test('finds the run’s path under a Playwright config’s folder, then the workspace folders', () => {
    expect(resolve('tests/login.spec.ts')).toBe(path.join(e2e, 'tests', 'login.spec.ts'));
    expect(resolve('tests\\login.spec.ts')).toBe(path.join(e2e, 'tests', 'login.spec.ts'));
    expect(resolve('package.json')).toBe(path.join(folder, 'package.json'));
  });

  test('takes an absolute path inside a workspace folder as given, and a CI path by its suffix', () => {
    expect(resolve(path.join(folder, 'package.json'))).toBe(path.join(folder, 'package.json'));
    expect(resolve('/home/runner/work/shop/e2e/tests/login.spec.ts')).toBe(path.join(e2e, 'tests', 'login.spec.ts'));
  });

  test('looks under the link’s root first when it lies in a workspace folder', () => {
    const web = path.join(folder, 'apps', 'web');
    expect(resolve('tests/cart.spec.ts', web)).toBe(path.join(web, 'tests', 'cart.spec.ts'));
    expect(resolve('tests/cart.spec.ts')).toBeNull();
    expect(resolve('tests/secret.spec.ts', other)).toBeNull();
  });

  test('never names a file outside the workspace folders', () => {
    expect(resolve(path.join(other, 'tests', 'secret.spec.ts'))).toBeNull();
    expect(resolve('../other/tests/secret.spec.ts')).toBeNull();
    const noFolder = { workspaceFolders: [], configRoots: [e2e] };
    expect(resolveOpenFile({ file: 'tests/login.spec.ts', root: null }, noFolder, exists)).toBeNull();
  });

  test('says which window to open it from when this one holds no such file', () => {
    expect(openLinkMissing('tests/a.spec.ts')).toContain('tests/a.spec.ts');
  });
});

describe('the Testing view', () => {
  const CHECKOUT = 'file:///w/tests/cart/checkout.spec.ts';
  const ROWS = 'file:///w/tests/rows.spec.ts';
  const test1 = (over: Partial<TreeTest> = {}): TreeTest => ({
    title: 'pays',
    suite: [],
    line: 2,
    endLine: 4,
    location: 'tests/checkout.spec.ts:3',
    testCaseId: 1,
    status: 'passed',
    failure: null,
    url: 'http://piwi/test-cases/1',
    tags: [],
    owner: null,
    quarantined: false,
    resultDurationMs: null,
    root: '/w',
    uri: CHECKOUT,
    playwright: [],
    ...over,
  });
  const node = (
    kind: TestTreeNode['kind'],
    id: string,
    label: string,
    children: TestTreeNode[] = [],
    uri: string | null = null,
  ): TestTreeNode => ({
    id,
    label,
    kind,
    uri,
    range: null,
    sortText: label,
    runnable: true,
    test: null,
    project: null,
    children,
  });
  const leaf = (id: string, test: TreeTest): TestTreeNode => ({
    ...node('test', id, test.title, [], test.uri),
    range: { start: test.line, end: test.endLine },
    test,
  });
  const checkoutId = 'spec\x1f/w\x1ftests/cart/checkout.spec.ts';
  const rowsId = 'spec\x1f/w\x1ftests/rows.spec.ts';
  const checkout = node(
    'spec',
    checkoutId,
    'checkout.spec.ts',
    [
      node(
        'describe',
        `${checkoutId}\x1ecart`,
        'cart',
        [
          leaf(
            `${checkoutId}\x1fcart\x1fpays`,
            test1({ suite: ['cart'], line: 3, location: 'tests/cart/checkout.spec.ts:4' }),
          ),
          leaf(
            `${checkoutId}\x1fcart\x1fpays\x1f2`,
            test1({ suite: ['cart'], line: 7, endLine: 9, testCaseId: 2, location: 'tests/cart/checkout.spec.ts:8' }),
          ),
        ],
        CHECKOUT,
      ),
      leaf(
        `${checkoutId}\x1fis new`,
        test1({
          title: 'is new',
          line: 12,
          testCaseId: null,
          status: null,
          location: 'tests/cart/checkout.spec.ts:13',
        }),
      ),
    ],
    CHECKOUT,
  );
  const tests = (children: TestTreeNode[]) => node('folder', 'folder\x1f/w\x1ftests', 'tests', children);
  const cart = (children: TestTreeNode[]) => node('folder', 'folder\x1f/w\x1ftests/cart', 'cart', children);
  const answer: TestItemsResult = {
    contexts: [
      {
        root: '/w',
        label: 'shop',
        listing: null,
        nodes: [tests([cart([checkout]), node('spec', rowsId, 'rows.spec.ts', [], ROWS)])],
      },
    ],
  };
  /** Each spec of an answer as `label: tests`, as its folders nest them. */
  const specs = (result: TestItemsResult): string[] => {
    const of = (nodes: readonly TestTreeNode[]): string[] =>
      nodes.flatMap((n) => (n.kind === 'spec' ? [`${n.label}: ${treeTests([n]).length}`] : of(n.children)));
    return result.contexts.flatMap((c) => of(c.nodes));
  };

  test('shows one config’s nodes as the service builds them, its tests first to last', () => {
    const tree = testTree(answer);
    expect(tree).toBe(answer.contexts[0]!.nodes);
    expect(treeTests(tree).map((t) => t.location)).toEqual([
      'tests/cart/checkout.spec.ts:4',
      'tests/cart/checkout.spec.ts:8',
      'tests/cart/checkout.spec.ts:13',
    ]);
    expect(treeHoldsSpec(answer, ROWS)).toBe(true);
    expect(treeHoldsSpec(answer, 'file:///w/tests/other.spec.ts')).toBe(false);
  });

  test('puts each Playwright config at the top when there are several, or when one could not be listed, saying why', () => {
    const two: TestItemsResult = {
      contexts: [answer.contexts[0]!, { root: '/w/e2e', label: 'e2e', listing: null, nodes: [] }],
    };
    expect(testTree(two).map((n) => [n.kind, n.label, n.id, n.error])).toEqual([
      ['config', 'shop', 'config\x1f/w', null],
      ['config', 'e2e', 'config\x1f/w/e2e', null],
    ]);
    const failed: TestItemsResult = {
      contexts: [
        {
          ...answer.contexts[0]!,
          listing: { at: null, error: 'Playwright is not installed in /w: run npm install there.', running: false },
        },
      ],
    };
    const [config] = testTree(failed);
    expect(config).toMatchObject({
      kind: 'config',
      error: 'Playwright is not installed in /w: run npm install there.',
      runnable: true,
    });
    expect(config!.children).toBe(answer.contexts[0]!.nodes);
  });

  test('says flaky beside a flaky test, which the view shows as passed, and tags it so its filter finds it', () => {
    const test = (status: TreeTest['status']): TreeTest => ({
      title: 'pays',
      suite: [],
      line: 4,
      endLine: 9,
      location: 'checkout.spec.ts:5',
      testCaseId: 7,
      status,
      failure: null,
      url: null,
      tags: [],
      owner: null,
      quarantined: false,
      resultDurationMs: null,
      root: '/w',
      uri: 'file:///w/checkout.spec.ts',
      playwright: [],
    });
    expect(testItemTags(test('flaky'))).toEqual(['flaky']);
    for (const status of ['passed', 'failed', 'skipped', 'running', 'unknown', null] as const) {
      expect(testItemTags(test(status)), String(status)).toEqual([]);
    }
    expect(testItemTags(null)).toEqual([]);
    // Its quarantine, Playwright tags and owner, as the catalog gives them.
    const known = { ...test('flaky'), tags: ['@smoke'], owner: 'Ada L', quarantined: true };
    expect(testItemTags(known)).toEqual(['flaky', 'quarantined', '@smoke', 'owner:Ada-L']);
  });

  test('shows a flaky test as passed, a failure with why and where, and nothing without a result', () => {
    expect(testOutcome('flaky', null)).toEqual({ state: 'passed' });
    expect(testOutcome('skipped', null)).toEqual({ state: 'skipped' });
    expect(testOutcome('running', null)).toEqual({ state: 'started' });
    // A test at a stop of the editor's own run still runs.
    expect(testOutcome('paused', null)).toEqual({ state: 'started' });
    expect(testOutcome('unknown', null)).toBeNull();
    expect(testOutcome(null, null)).toBeNull();
    const failure = {
      line: 6,
      headline: 'Timed out',
      message: 'Error: locator.click: Timeout 5000ms exceeded.',
      executionId: 900,
      url: 'http://piwi/test-run-cases/900',
      state: 'failing' as const,
    };
    expect(testOutcome('failed', failure)).toEqual({
      state: 'failed',
      message: 'Timed out\n\nError: locator.click: Timeout 5000ms exceeded.',
      line: 6,
    });
    expect(failureMessage({ ...failure, message: 'Timed out', state: 'edited' })).toBe(
      'Timed out\n\nThe line it failed at changed since the run.',
    );
    expect(testOutcome('failed', null)).toEqual({ state: 'failed', message: 'Failed', line: null });
    // The diagnostic on the line says the headline: the Testing view's message gives the error alone.
    expect(failureMessage({ ...failure, diagnosed: true })).toBe('Error: locator.click: Timeout 5000ms exceeded.');
    expect(failureMessage({ ...failure, message: 'Timed out', diagnosed: true })).toBe('Timed out');
    expect(failureMessage({ ...failure, message: '', diagnosed: true })).toBe('Failed');
  });

  test('takes one spec’s own answer in place, and lets a spec the service no longer answers leave with its folders', () => {
    const edited = test1({ line: 9, location: 'tests/rows.spec.ts:10', uri: ROWS });
    const one: TestItemsResult = {
      contexts: [
        {
          ...answer.contexts[0]!,
          nodes: [tests([node('spec', rowsId, 'rows.spec.ts', [leaf(`${rowsId}\x1fpays`, edited)], ROWS)])],
        },
      ],
    };
    expect(specs(withSpec(answer, ROWS, one))).toEqual(['checkout.spec.ts: 3', 'rows.spec.ts: 1']);
    expect(specs(withSpec(answer, ROWS, { contexts: [] }))).toEqual(['checkout.spec.ts: 3']);
    // The cart folder held checkout.spec.ts alone: it leaves with it.
    const gone = withSpec(answer, CHECKOUT, { contexts: [] });
    expect(gone.contexts[0]!.nodes[0]!.children.map((n) => n.label)).toEqual(['rows.spec.ts']);
    expect(specs(withSpec({ contexts: [] }, ROWS, one))).toEqual(['rows.spec.ts: 1']);
  });

  test('publishes the results again when the run, its baseline or the runs laid over it change, and names them', () => {
    const runs = (over: Partial<RunStatusResult['contexts'][number]> = {}): RunStatusResult => ({
      contexts: [
        {
          root: '/w',
          branch: 'main',
          run: {
            id: 120,
            status: 'failed',
            startTime: '2026-10-01T10:00:00Z',
            totalTests: 3,
            passedTests: 2,
            failedTests: 1,
            flakyTests: 0,
            skippedTests: 0,
            url: 'http://piwi/test-runs/120',
          },
          failures: 1,
          overlays: 0,
          ...over,
        },
      ],
    });
    expect(resultsKey(runs())).toBe(resultsKey(runs({ updatedAt: '2026-10-01T11:00:00Z' })));
    expect(resultsKey(runs())).not.toBe(resultsKey(runs({ overlays: 1 })));
    expect(resultsKey(runs())).not.toBe(resultsKey(runs({ failures: 0, resolved: 1 })));
    expect(resultsRunName(runs())).toBe('Piwi: run #120 on main');
    expect(resultsRunName(null)).toBe('Piwi: the latest runs');
    expect(liveRunName({ runId: 124, own: true } as LiveRun)).toBe('Piwi: your run #124');
    expect(liveRunName({ runId: 124, own: true, label: 'Started by Claude Code' } as LiveRun)).toBe(
      'Piwi: run #124 (Started by Claude Code)',
    );
    expect(liveRunName({ runId: 125, own: false } as LiveRun)).toBe('Piwi: run #125');
    // A CI run of the branch says so: it is not the person's tests running.
    expect(liveRunName({ runId: 126, own: false, ci: true, branch: 'main' } as LiveRun)).toBe(
      'Piwi: CI run #126 on main',
    );
  });

  test('passes a test no run followed when every command exited with 0, and is an error otherwise', () => {
    expect(unfollowedOutcome([0, 0])).toEqual({ state: 'passed' });
    expect(unfollowedOutcome([0, 1])).toEqual({
      state: 'errored',
      message:
        'Piwi has no result for this test: the run exited with code 1, and its results did not reach the instance.',
    });
    expect(unfollowedOutcome([null])).toMatchObject({ message: expect.stringContaining('the run was stopped') });
  });

  test('takes a spec by its name, as the service does', () => {
    expect(
      ['/w/a.spec.ts', '/w/b.test.mjs', '/w/c.spec.tsx', '/w/d.ts', '/w/.spec.ts'].map((f) => SPEC_FILE.test(f)),
    ).toEqual([true, true, true, false, false]);
  });
});

describe('notConnectedNotice', () => {
  const ctx = (over: Partial<StatusResult['contexts'][number]>): StatusResult['contexts'][number] => ({
    root: '/w',
    connected: false,
    serverUrl: null,
    source: null,
    projectId: null,
    projectName: null,
    branch: null,
    locators: 0,
    reachedFiles: 0,
    problem: null,
    ...over,
  });

  test('says that an instance is not running in the service’s words, never that it does not answer', () => {
    const problem = 'https://piwi.corp: the instance is not running: it is starting, or whoever runs it stopped it';
    expect(
      notConnectedNotice({ contexts: [ctx({ serverUrl: 'https://piwi.corp', problem, problemKind: 'unreachable' })] }),
    ).toEqual({ message: `Piwi: ${problem}. Piwi tries again on its own.`, action: 'retry' });
  });

  test('says nothing while a context is connected', () => {
    expect(notConnectedNotice({ contexts: [ctx({ connected: true })] })).toBeNull();
  });

  test('tells an instance that does not answer, one still being read and no connection apart', () => {
    expect(
      notConnectedNotice({
        contexts: [ctx({ serverUrl: 'https://piwi.corp', problem: 'Could not reach', problemKind: 'unreachable' })],
      }),
    ).toEqual({ message: 'Piwi: Could not reach. Piwi tries again on its own.', action: 'retry' });
    expect(
      notConnectedNotice({ contexts: [ctx({ serverUrl: 'https://piwi.corp', problemKind: 'unreachable' })] }),
    ).toEqual({ message: 'Piwi: https://piwi.corp does not answer. Piwi tries again on its own.', action: 'retry' });
    expect(notConnectedNotice({ contexts: [ctx({ serverUrl: 'https://piwi.corp' })] })).toEqual({
      message: 'Piwi: still reading the instance.',
      action: null,
    });
    expect(notConnectedNotice({ contexts: [ctx({})] })).toEqual({ message: NOT_CONNECTED, action: 'connect' });
    expect(notConnectedNotice(null)).toEqual({ message: NOT_CONNECTED, action: 'connect' });
  });
});

describe('how every run of the window starts', () => {
  test('reads the settings, a value of another type or outside the choices as its default', () => {
    expect(runStartChoices(undefined, undefined)).toEqual({ headed: false, holdFailures: 'auto' });
    expect(runStartChoices(true, 'on')).toEqual({ headed: true, holdFailures: 'on' });
    expect(runStartChoices('true', 'always')).toEqual({ headed: false, holdFailures: 'auto' });
  });

  test('sends headed when on, and Hold failures when on or off: Auto leaves both to the service', () => {
    expect(runStartOptions({ headed: false, holdFailures: 'auto' })).toEqual({});
    expect(runStartOptions({ headed: true, holdFailures: 'auto' })).toEqual({ headed: true });
    expect(runStartOptions({ headed: false, holdFailures: 'on' })).toEqual({ holdFailures: true });
    expect(runStartOptions({ headed: true, holdFailures: 'off' })).toEqual({ headed: true, holdFailures: false });
  });

  test('goes with every run’s arguments, a selection’s and a verification’s, but a debug run’s', () => {
    const choices = { headed: true, holdFailures: 'off' } as const;
    expect(withRunStart({ uri: 'file:///w/a.spec.ts', testIds: [1] }, choices)).toEqual({
      uri: 'file:///w/a.spec.ts',
      testIds: [1],
      headed: true,
      holdFailures: false,
    });
    expect(withRunStart({ uri: 'file:///w/a.spec.ts', testIds: [], repeat: 3 }, choices)).toMatchObject({
      repeat: 3,
      headed: true,
    });
    expect(withRunStart({ uri: 'file:///w/a.spec.ts', key: 'smoke' }, choices)).toEqual({
      uri: 'file:///w/a.spec.ts',
      key: 'smoke',
      headed: true,
      holdFailures: false,
    });
    // Debug with Piwi names its own start: headed, holding its failures, whatever the choices.
    const debugging = { uri: 'file:///w/a.spec.ts', testIds: [1], headed: true, holdFailures: true };
    expect(withRunStart(debugging, { headed: false, holdFailures: 'off' })).toEqual(debugging);
    const debug = {
      uri: 'file:///w/a.spec.ts',
      testIds: [],
      debug: { stop: { uri: 'file:///w/a.spec.ts', line: 4 }, title: 'pays' },
    };
    expect(withRunStart(debug, choices)).toBe(debug);
  });

  test('are named in the status bar item’s tooltip, with the link that changes them', () => {
    expect(runStartLine({ headed: true, holdFailures: 'auto' })).toBe(
      'Run headed: on · Hold failures: Auto · [Run options…](command:piwi.runOptions)',
    );
    expect(runStartLine({ headed: false, holdFailures: 'off' })).toBe(
      'Run headed: off · Hold failures: Off · [Run options…](command:piwi.runOptions)',
    );
  });

  test('word Hold failures as the editors’ words table does, in the setting too', () => {
    const whole = (['hold.auto', 'hold.on', 'hold.off'] as const).map((key) => `${CLIENT_WORDS[key]}.`);
    expect((manifestSetting('piwi.runHoldFailures') as { enumDescriptions: string[] }).enumDescriptions).toEqual(whole);
    expect(HOLD_FAILURES_CHOICES.map((c) => [c.label, `${c.detail}.`])).toEqual([
      ['Auto', whole[0]],
      ['On', whole[1]],
      ['Off', whole[2]],
    ]);
  });

  test('Run options… offers both, with the current choice', () => {
    const picks = runOptionPicks({ headed: false, holdFailures: 'on' });
    expect(picks.map((p) => [p.option, p.label, p.description])).toEqual([
      ['headed', 'Run headed', 'Off'],
      ['holdFailures', 'Hold failures', 'On'],
    ]);
    // Run headed off leaves a run with breakpoints headless, unless its reporter stops at none headless.
    expect(picks[0]!.detail).toBe(
      'Runs follow the Playwright config, headed for a page.pause() or, with a reporter older than 0.62.0, a breakpoint. Pick to run every test headed.',
    );
  });
});

describe('the status item while runs are followed', () => {
  test('shows the service’s line after its state’s glyph, and how long a pausing test has waited in its call', () => {
    expect(runLineText({ text: 'Piwi: held at its failure · a.spec.ts:4', state: 'held', calls: 1 }, 0)).toBe(
      '$(error) Piwi: held at its failure · a.spec.ts:4',
    );
    expect(runLineText({ text: 'Piwi: run #124 · 4 of 9 · 1 failed', state: 'running', calls: 0 }, 0)).toBe(
      '$(loading~spin) Piwi: run #124 · 4 of 9 · 1 failed',
    );
    const pausing = {
      text: 'Piwi: pausing… · waits in waitForResponse',
      state: 'pausing' as const,
      calls: 0,
      since: '2026-10-25T10:00:00.000Z',
    };
    expect(runLineText(pausing, Date.parse('2026-10-25T10:00:12.900Z'))).toBe(
      '$(debug-pause) Piwi: pausing… · waits in waitForResponse · 12 s',
    );
  });

  test('draws a failure with the error glyph and a stop or a Pause on its way with the pause glyph', () => {
    expect(RUN_LINE_GLYPHS.held).toBe(RUN_LINE_GLYPHS.failed);
    expect(RUN_LINE_GLYPHS.pausing).toBe(RUN_LINE_GLYPHS.stopped);
    expect(new Set(Object.values(RUN_LINE_GLYPHS)).size).toBe(6);
  });
});

describe('the status item while the editor service is not running', () => {
  test('says so, starts it again on a click, and offers the log from its tooltip', () => {
    const view = serviceDownView();
    expect(view.text).toBe('$(warning) Piwi: not running');
    expect(view.action).toBe('restart');
    expect(view.tooltip).toContain('[Restart the editor service](command:piwi.restartService)');
    expect(view.tooltip).toContain('[Open the log](command:piwi.openLog)');
    for (const command of ['piwi.restartService', 'piwi.openLog']) expect(STATUS_TOOLTIP_COMMANDS).toContain(command);
  });
});

describe('the failures view’s description', () => {
  test('says how it groups, and the baseline it compares with', () => {
    expect(failuresViewDescription('file', undefined)).toBe('by file');
    expect(failuresViewDescription('cluster', 'CI run #124 on main')).toBe(
      'by cluster · Baseline: CI run #124 on main',
    );
    expect(failuresViewDescription('owner', '')).toBe('by owner');
  });
});

describe('the coverage view', () => {
  const result = {
    uri: 'file:///w/src/basket.ts',
    state: 'exact' as const,
    executed: [
      { start: 7, end: 8, tests: 2 },
      { start: 16, end: 18, tests: 1 },
    ],
    notRun: [{ start: 10, end: 10 }],
    changed: [],
    tests: 2,
    executedLines: 5,
    executableLines: 8,
    blob: 'b',
    label: null,
  };

  test('counts the lines run of the executable ones, and lists each span with the tests that ran it', () => {
    expect(testCoverageOf(result)).toEqual({
      count: { covered: 5, total: 8 },
      spans: [
        { start: 7, end: 8, executed: 2 },
        { start: 10, end: 10, executed: 0 },
        { start: 16, end: 18, executed: 1 },
      ],
    });
    // A run that recorded no executable lines: those run, and those known not run, are the total.
    expect(testCoverageOf({ ...result, executableLines: null }).count).toEqual({ covered: 5, total: 6 });
  });
});

describe('the environment item', () => {
  const context = (root: string, environment: StatusResult['contexts'][number]['environment']) => ({
    root,
    connected: true,
    serverUrl: 'https://piwi.example.com',
    source: 'environment' as const,
    projectId: 7,
    projectName: 'Acme',
    environment,
    branch: 'main',
    locators: 0,
    reachedFiles: 0,
    problem: null,
  });
  const staging = {
    id: 4,
    text: 'Staging',
    tooltip: 'The runs Piwi starts for Acme are for Staging.',
    protected: false,
  };
  const production = { id: 5, text: 'Production', tooltip: 'Protected.', protected: true };

  test('shows the environment of the active file’s config, or none, and else of the first that shows one', () => {
    const status = { contexts: [context('/w/a', null), context('/w/b', staging), context('/w/b/c', production)] };
    expect(environmentItem(status, '/w/b/c/tests/x.spec.ts')).toEqual({
      root: '/w/b/c',
      text: '$(lock) Production',
      tooltip: 'Protected.',
      protected: true,
    });
    // The active file's config shows none: no other config's environment stands in for it.
    expect(environmentItem(status, '/w/a/x.spec.ts')).toBeNull();
    expect(environmentItem(status, '/elsewhere/notes.md')).toMatchObject({
      root: '/w/b',
      text: '$(server-environment) Staging',
    });
    expect(environmentItem({ contexts: [context('/w/a', null)] }, null)).toBeNull();
    expect(environmentItem(null, null)).toBeNull();
  });

  test('keeps a choice per root, none as no entry', () => {
    const qa = { id: 6, name: 'QA', serverUrl: 'https://piwi.example.com', projectId: 7 };
    const kept = withEnvironment({ '/a': { ...qa, id: 4, name: 'Staging' } }, '/b', qa);
    expect(kept).toEqual({ '/a': { ...qa, id: 4, name: 'Staging' }, '/b': qa });
    expect(withEnvironment(kept, '/a', null)).toEqual({ '/b': qa });
  });
});

describe('the Runs window panel', () => {
  test('frames the hub’s page alone, with no script of its own', () => {
    const html = runsWindowHtml('http://127.0.0.1:4100/runs/?ref=a&b=1#pass=t"k');
    expect(html).toContain('frame-src http://127.0.0.1:4100;');
    expect(html).toContain('src="http://127.0.0.1:4100/runs/?ref=a&amp;b=1#pass=t&quot;k"');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('script-src');
    expect(html).toContain('allow="clipboard-write"');
  });

  test('shows the page again once the service listens elsewhere, or for another run to show first', () => {
    const shown = 'http://127.0.0.1:4100/runs/?ref=ed-1';
    expect(showsRunsWindowAgain(shown, 'http://127.0.0.1:4100/runs/?ref=ed-1#pass=b')).toBe(false);
    expect(showsRunsWindowAgain(shown, 'http://127.0.0.1:4100/runs/#pass=b')).toBe(false);
    expect(showsRunsWindowAgain(shown, 'http://127.0.0.1:4100/runs/?ref=ed-2#pass=b')).toBe(true);
    expect(showsRunsWindowAgain(shown, 'http://127.0.0.1:4200/runs/#pass=b')).toBe(true);
  });
});

/**
 * The editors' actions: each one's id in VS Code (a command of `apps/vscode/package.json`) and in JetBrains (actions
 * of `apps/jetbrains/.../plugin.xml`), and the one title both show. `tests/actions.test.ts` holds both manifests to it.
 *
 * A title is in sentence case. It ends with an ellipsis when the action asks for a choice from a list or for typed input
 * before it acts (a name, a start page, a request to mock); a pick in the test's page and a confirmation take none. Two
 * words are each editor's own: `{cursor}` (VS Code's cursor, JetBrains' caret) and `{window}` (what a VS Code window or
 * a JetBrains project holds). An entry of a platform's New menu is titled by the file it creates, a noun, in an entry of
 * its own beside the action it runs.
 *
 * A title says what happens, so two actions never share one, and actions alike differ in their first words. A toggle
 * names both its states ("Show or hide …", "Turn … on or off"), JetBrains' check mark showing which one holds. An action
 * at a stop ends with "at the stop"; the controls drawn at the stop (the pause bar, the stopped line's lens or inlay,
 * Piwi Picker's Runs window) name it without the place: Pick a locator, Record, Assert, End the test.
 */
export interface EditorAction {
  title: string;
  /** VS Code's command id, for an action VS Code has. */
  vscode?: string;
  /** JetBrains' action ids, for an action JetBrains has: one per place that registers it on its own. */
  jetbrains?: string[];
  /** The one editor where the action asks for a choice first, its title then ending with an ellipsis there alone. */
  asksIn?: Editor;
}

export type Editor = 'vscode' | 'jetbrains';

/** The words each editor says its own way. */
export const EDITOR_WORDS: Record<Editor, Record<'cursor' | 'window', string>> = {
  vscode: { cursor: 'cursor', window: 'window' },
  jetbrains: { cursor: 'caret', window: 'project' },
};

/** An action's title as one editor shows it. */
export function actionTitle(action: EditorAction, editor: Editor): string {
  const words = action.title.replace(
    /\{(cursor|window)\}/g,
    (_, word: 'cursor' | 'window') => EDITOR_WORDS[editor][word],
  );
  return action.asksIn === editor ? `${words}…` : words;
}

export const EDITOR_ACTIONS: readonly EditorAction[] = [
  { title: 'Connect…', vscode: 'piwi.connect', jetbrains: ['Piwi.Connect'] },
  { title: 'Disconnect', vscode: 'piwi.disconnect', jetbrains: ['Piwi.Disconnect'] },
  { title: 'Open settings', vscode: 'piwi.openSettings', jetbrains: ['Piwi.OpenSettings'] },
  { title: 'Open the log', vscode: 'piwi.openLog', jetbrains: ['Piwi.OpenLog'] },
  { title: 'Read the instance and the configs again', vscode: 'piwi.refresh', jetbrains: ['Piwi.Refresh'] },
  { title: 'Restart the editor service', vscode: 'piwi.restartService', jetbrains: ['Piwi.RestartService'] },
  { title: 'Open the Piwi menu', vscode: 'piwi.statusMenu' },
  { title: 'Refresh the latest run', vscode: 'piwi.refreshRun', jetbrains: ['Piwi.RefreshRun'] },
  { title: 'Run the tests that reach this file', vscode: 'piwi.runTestsForFile', jetbrains: ['Piwi.RunTestsForFile'] },
  { title: 'Run the test at the {cursor}', vscode: 'piwi.runTestAtCursor', jetbrains: ['Piwi.RunTestAtCursor'] },
  { title: 'Debug the test at the {cursor}', vscode: 'piwi.debugTestAtCursor', jetbrains: ['Piwi.DebugTestAtCursor'] },
  {
    title: 'Verify the test at the {cursor} ×3',
    vscode: 'piwi.verifyTestAtCursor',
    jetbrains: ['Piwi.VerifyTestAtCursor'],
  },
  { title: 'Run this spec', vscode: 'piwi.runSpec', jetbrains: ['Piwi.RunSpec'] },
  { title: "Show the test's actions", vscode: 'piwi.testActions', asksIn: 'vscode' },
  { title: 'Run a saved selection…', vscode: 'piwi.runSelection', jetbrains: ['Piwi.RunSelection'] },
  { title: 'Open in dashboard', vscode: 'piwi.openInDashboard', jetbrains: ['Piwi.OpenInDashboard'] },
  { title: 'Open the latest run', vscode: 'piwi.openRun', jetbrains: ['Piwi.OpenLatestRun'] },
  { title: 'Open the page of a run of this {window}', vscode: 'piwi.openRunPage', jetbrains: ['Piwi.OpenRunPage'] },
  { title: 'Turn hold failures on or off for the run', vscode: 'piwi.holdFailures', jetbrains: ['Piwi.HoldFailures'] },
  {
    title: 'Copy the MCP server configuration',
    vscode: 'piwi.copyMcpConfiguration',
    asksIn: 'vscode',
    jetbrains: ['Piwi.CopyMcpConfiguration'],
  },
  {
    title: "Copy the runs' MCP server configuration for agents",
    vscode: 'piwi.copyRunsMcpConfiguration',
    asksIn: 'vscode',
    jetbrains: ['Piwi.CopyRunsMcpConfiguration'],
  },
  {
    title: "Reset the runs' MCP server token",
    vscode: 'piwi.resetRunsMcpToken',
    jetbrains: ['Piwi.ResetRunsMcpToken'],
  },
  { title: 'Pair with Piwi Picker', vscode: 'piwi.pairPicker', jetbrains: ['Piwi.PairPicker'] },
  {
    title: 'Copy the pairing address for Piwi Picker',
    vscode: 'piwi.copyPickerAddress',
    jetbrains: ['Piwi.CopyPickerAddress'],
  },
  { title: 'Allow Piwi Picker to pair', vscode: 'piwi.allowPickerPairing', asksIn: 'vscode' },
  { title: "Deny Piwi Picker's pairing request", vscode: 'piwi.denyPickerPairing' },
  { title: 'Unpair Piwi Picker', vscode: 'piwi.unpairPicker', jetbrains: ['Piwi.UnpairPicker'] },
  { title: 'Run with Piwi', vscode: 'piwi.runTest', jetbrains: ['Piwi.Failure.RunTest', 'Piwi.Tests.Run'] },
  { title: 'Debug with Piwi', vscode: 'piwi.debugFailure', jetbrains: ['Piwi.Failure.Debug', 'Piwi.Tests.Debug'] },
  {
    title: 'Verify ×3 with Piwi',
    vscode: 'piwi.verifyFailure',
    jetbrains: ['Piwi.Failure.Verify', 'Piwi.Tests.Verify'],
  },
  { title: 'Go to the test', vscode: 'piwi.goToFailureTest', jetbrains: ['Piwi.Failure.GoToTest'] },
  { title: 'Re-run the failing tests', vscode: 'piwi.rerunFailing', jetbrains: ['Piwi.RerunFailing'] },
  { title: 'Compare with…', vscode: 'piwi.compareWith', jetbrains: ['Piwi.CompareWith'] },
  { title: 'Choose environment…', vscode: 'piwi.chooseEnvironment', jetbrains: ['Piwi.ChooseEnvironment'] },
  { title: 'Copy context for agent', vscode: 'piwi.copyAgentContext', jetbrains: ['Piwi.Failure.CopyContext'] },
  { title: 'Show or hide the coverage marks', vscode: 'piwi.toggleCoverage', jetbrains: ['Piwi.ToggleCoverageMarks'] },
  { title: 'Reproduce in the desktop app', vscode: 'piwi.reproduceInDesktop', jetbrains: ['Piwi.Failure.Reproduce'] },
  {
    title: 'Find the breaking commit in the desktop app',
    vscode: 'piwi.bisectInDesktop',
    jetbrains: ['Piwi.Failure.FindBreakingCommit'],
  },
  {
    title: 'Run Flake Lab on its untested suspects in the desktop app',
    vscode: 'piwi.flakeLabInDesktop',
    jetbrains: ['Piwi.Failure.FlakeLab'],
  },
  { title: 'File an issue', vscode: 'piwi.fileIssue', jetbrains: ['Piwi.Failure.FileIssue'] },
  { title: 'Open the trace', vscode: 'piwi.openTrace', jetbrains: ['Piwi.Failure.OpenTrace'] },
  { title: 'Open the screenshot', vscode: 'piwi.openScreenshot', jetbrains: ['Piwi.Failure.OpenScreenshot'] },
  { title: 'Record here…', vscode: 'piwi.record', jetbrains: ['Piwi.RecordHere', 'Piwi.RecordHereGenerate'] },
  { title: 'Record a new test file…', vscode: 'piwi.recordFile', jetbrains: ['Piwi.RecordNewFile'] },
  { title: 'Playwright test (recorded)…', jetbrains: ['Piwi.NewRecordedTest'] },
  { title: 'Stop recording', vscode: 'piwi.stopRecording', jetbrains: ['Piwi.StopRecording'] },
  { title: 'Pause recording', vscode: 'piwi.pauseRecording', jetbrains: ['Piwi.PauseRecording'] },
  { title: 'Resume recording', vscode: 'piwi.resumeRecording', jetbrains: ['Piwi.ResumeRecording'] },
  { title: 'Pause the run', vscode: 'piwi.pauseRun', jetbrains: ['Piwi.PauseRun'] },
  { title: 'Stop the run', vscode: 'piwi.stopRun', jetbrains: ['Piwi.StopRun'] },
  { title: 'Resume the run', vscode: 'piwi.resumeRun', jetbrains: ['Piwi.ResumeRun'] },
  { title: 'Step to the next call', vscode: 'piwi.stepRun', jetbrains: ['Piwi.StepRun'] },
  { title: 'Run to the {cursor}', vscode: 'piwi.runToCursor', jetbrains: ['Piwi.RunToCaret'] },
  { title: 'Finish the test', vscode: 'piwi.finishRun', jetbrains: ['Piwi.FinishRun'] },
  { title: 'End the test', vscode: 'piwi.endTest', jetbrains: ['Piwi.EndTest'] },
  { title: 'Show the paused page', vscode: 'piwi.showPausedPage', jetbrains: ['Piwi.ShowPausedPage'] },
  { title: "Watch a worker's test", vscode: 'piwi.watchWorker', jetbrains: ['Piwi.WatchWorker'] },
  { title: 'Open the Runs window', vscode: 'piwi.openRunsWindow', jetbrains: ['Piwi.OpenRunsWindow'] },
  { title: "Pause and watch a worker's test", vscode: 'piwi.pauseAndWatch', jetbrains: ['Piwi.PauseAndWatch'] },
  { title: 'Open the trace so far', vscode: 'piwi.openTraceSoFar', jetbrains: ['Piwi.OpenTraceSoFar'] },
  { title: 'Pick a locator at the stop', vscode: 'piwi.pickAtStop', jetbrains: ['Piwi.PickAtStop'] },
  { title: 'Record at the stop', vscode: 'piwi.recordAtStop', jetbrains: ['Piwi.RecordAtStop'] },
  { title: 'Assert at the stop', vscode: 'piwi.assertAtStop', jetbrains: ['Piwi.AssertAtStop'] },
  { title: 'Assert a region at the stop', vscode: 'piwi.assertRegionAtStop', jetbrains: ['Piwi.AssertRegionAtStop'] },
  { title: 'Mock a request at the stop…', vscode: 'piwi.mockAtStop', jetbrains: ['Piwi.MockAtStop'] },
  {
    title: "Share the stopped test's browser with Playwright tools",
    vscode: 'piwi.shareWithPlaywright',
    jetbrains: ['Piwi.ShareWithPlaywright'],
  },
  { title: "Show the run's flaky tests", vscode: 'piwi.showFlakyTests', jetbrains: ['Piwi.ShowFlakyTests'] },
  { title: "Show the stopped test's browser", vscode: 'piwi.showBrowser', jetbrains: ['Piwi.ShowBrowser'] },
  { title: 'Share the run live on the team instance', vscode: 'piwi.shareRunLive', jetbrains: ['Piwi.ShareRunLive'] },
  { title: 'Stop sharing the run live', vscode: 'piwi.stopSharingRun', jetbrains: ['Piwi.StopSharingRun'] },
  {
    title: "Share this {window}'s runs live until I stop",
    vscode: 'piwi.shareWindowLive',
    jetbrains: ['Piwi.ShareWindowLive'],
  },
  {
    title: "Stop sharing this {window}'s runs live",
    vscode: 'piwi.stopSharingWindowLive',
    jetbrains: ['Piwi.StopSharingWindowLive'],
  },
  { title: 'Get started', vscode: 'piwi.getStarted', jetbrains: ['Piwi.GetStarted'] },
  { title: 'Run options…', vscode: 'piwi.runOptions', jetbrains: ['Piwi.RunOptions'] },
  { title: "Open the branch's run in progress", vscode: 'piwi.openLiveRun' },
  { title: 'Run tests', vscode: 'piwi.runTests' },
  { title: 'Group the failures by…', vscode: 'piwi.groupFailuresBy', jetbrains: ['Piwi.GroupFailuresBy'] },
  { title: 'Follow the active editor', vscode: 'piwi.toggleFollowEditor' },
  { title: 'Stop following the active editor', vscode: 'piwi.stopFollowingEditor' },
  { title: 'Run a command', vscode: 'piwi.runCommand' },
  { title: 'Copy text', vscode: 'piwi.copyText' },
  { title: 'Reproduce, bisect or run Flake Lab in the desktop app', vscode: 'piwi.desktopJob' },
  { title: 'Look into this flake…', vscode: 'piwi.lookIntoFlake' },
  { title: 'Shared live: open the run page, copy its link or stop sharing…', vscode: 'piwi.liveMenu' },
  { title: 'Write code at the stop…', vscode: 'piwi.codeAtStop' },
  { title: 'Turn headed runs on or off', vscode: 'piwi.toggleRunHeaded', jetbrains: ['Piwi.RunHeaded'] },
  {
    title: "Hold failures from each run's start…",
    vscode: 'piwi.setRunHoldFailures',
    jetbrains: ['Piwi.RunHoldFailures'],
  },
  {
    title: "Copy the runs' MCP server configuration for Claude Code or Cursor",
    jetbrains: ['Piwi.CopyRunsMcpHttpConfiguration'],
  },
  { title: 'Open the documentation', vscode: 'piwi.openDocumentation', jetbrains: ['Piwi.OpenDocumentation'] },
  { title: 'Go to the stopped line', vscode: 'piwi.showStop', jetbrains: ['Piwi.ShowStop'] },
  { title: 'Open the failures', vscode: 'piwi.openFailures', jetbrains: ['Piwi.OpenFailures'] },
  { title: 'Node.js settings…', jetbrains: ['Piwi.NodeSettings'] },
  { title: 'Go to the recorded lines', jetbrains: ['Piwi.GoToRecordedLines'] },
];

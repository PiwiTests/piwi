# VS Code extension: agent guide

Rules for working inside `apps/vscode/`: the Piwi extension for VS Code, published as `piwitests.piwi` on the
[Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=PiwiTests.piwi) and Open VSX. It is a
thin client of the editor service: it starts the service and draws its answers. Read
[`../../AGENTS.md`](../../AGENTS.md) and [`../../packages/editor/AGENTS.md`](../../packages/editor/AGENTS.md) first. How
each feature works is in [`ARCHITECTURE.md`](ARCHITECTURE.md); the protocol is in
[`packages/editor/ARCHITECTURE.md`](../../packages/editor/ARCHITECTURE.md#protocol).

## Rules

### Service and protocol

- **No logic that the JetBrains plugin would need too.** Diagnostics, quick fixes, hover and every other answer come
  from the service; this extension draws them, and a new feature starts as a service request.
- **A word both editors write themselves is read from `@piwitests/editor/words`** (`words.json`: a stop's controls and
  code actions, a recording's states, a worker's name, the choices of Hold failures), never written here again; the
  JetBrains plugin restates the file and `GlueTest` holds its copy to it.
- **The words both editors compute from the same answer are held equal by the golden fixtures**
  (`packages/editor/tests/golden/`: the status bar's text, the Runs rows, a spec's test marks and lens rows, the Piwi
  Picker view's words, the failures view's sentence and links in each state):
  `tests/golden.test.ts` here and `GlueTest` (the marks and rows: `PiwiPluginTest`, drawn by the gutter's annotator and
  the Code Vision providers) read the same file, so a change to either side's words changes the fixture and the other
  side.
- **The service's answer for the integration fixture's spec, with the marks and Piwi's lens rows VS Code computes from
  it, is the golden file `vscode-spec.json`**, which `PiwiPluginTest` draws from too: the integration suite fails when
  it changes, and records it again with `PIWI_GOLDEN_WRITE=1` (`xvfb-run -a npm run vscode:test:integration`, then
  `npm run editor:format` in `packages/editor`).
- **A setting is registered in the editor service's settings registry first** (`packages/editor/src/settings.json`: its
  group, order, scope, type, default and choice labels); `package.json`'s groups follow it, a team's option
  window-scoped and a person's application-scoped, written to the user's settings. Checked by `tests/settings.test.ts`.
- **The walkthrough is the editor service's onboarding script** (`packages/editor/src/onboarding.json`): its steps'
  titles, texts, buttons and screenshots, which `build.mjs` copies to `dist/walkthrough/`. Checked by
  `tests/walkthrough.test.ts`, which also holds the settings step to the settings registry.
- **A command's title is the action catalog's title** (`packages/editor/src/actions.ts`), the same as JetBrains' but
  the cursor for the caret and the window for the project. `packages/editor/tests/actions.test.ts` holds `package.json`
  to it.
- **The command ids the service names are part of the protocol.** They are the ids of `PiwiCommand.command` in
  `packages/editor/src/protocol.ts`, and `piwi.copyAgentContext` in a test's action list: renaming one changes the service and
  both clients in the same change ([Clients and versions](../../packages/editor/ARCHITECTURE.md#clients-and-versions)),
  and is a breaking change for users, whose keybindings and settings name the ids (`proposals/1.0-stabilization.md`
  freezes them, with the extension's own command ids, settings and MCP provider ids, `piwi.mcp` and `piwi.runs`). A new
  command id, setting, view or submenu is registered in its D25 in the same change
  (`apps/application/tests/unit/editor-ids-register.test.ts`).
  `tests/walkthrough.test.ts` also fails when a walkthrough step names a command, view or context key that no longer
  exists.
- **Credentials are handed to the service only when they differ from the ones last handed** (`handChangedCredentials`,
  250 ms after the last change of a burst). Each handing makes the service read everything again.
  ([Service, lenses and credentials](ARCHITECTURE.md#service-lenses-and-credentials))
- **The failures view and the coverage marks keep what the service pushes.** The failures view keeps the answer
  `piwi/failuresChanged` carries, and an edit asks for no coverage: the service pushes `piwi/coverageChanged`.
  (`piwi/statusChanged` still makes the extension read the status, the failures, the coverage and the MCP servers
  again.)
  ([Failures view](ARCHITECTURE.md#failures-view))
- **`src/glue.ts`, `src/connect.ts`, `src/breakpoints.ts`, `src/send-listener.ts`, `src/run-control.ts`,
  `src/picker-pairing.ts` and `src/debug-link.ts` use no VS Code API.** Put logic that needs no editor there, so the unit tests (`npm run vscode:test`) cover it.
  ([The pure half](ARCHITECTURE.md#the-pure-half))
- **A run control names the stop it answers, and a line sent for a run is a line of the run's code.** Resume, Step, Run
  to the cursor, Finish and End the test at a stop pass the stop's `since` (End the test while a Pause waits, `give-up`,
  answers no stop, and a command naming one never reaches it: `endChoice`); Run to the cursor and
  `piwi/setRunBreakpoints` map the editor's lines back through `EditLog` (`runPlaces` for the breakpoints). Checked by
  `tests/run-control.test.ts`.
  ([Run control](ARCHITECTURE.md#run-control); the service's side: [Controls, breakpoints and the paused
  page](../../packages/editor/ARCHITECTURE.md#controls-breakpoints-and-the-paused-page))
- **The code a stop makes is one workspace edit, made only in the version of its document the service placed it in**
  (else the file as saved; otherwise a warning offers **Copy the code**), so it never lands on a line the service did
  not choose. Checked by `tests/run-control.test.ts` ("the code a stop makes") and the integration suite.
  ([Code from a stop](ARCHITECTURE.md#code-from-a-stop))
- **A rerun under the ref of a run that ended maps its lines from when it is first heard (`heardSession`)**, never
  from the ended run's start. Checked by `tests/run-control.test.ts` ("map a rerun’s lines …").
  ([Run control](ARCHITECTURE.md#run-control))

### Editors and workspaces

- **`engines.vscode` stays at the oldest version `vscode-languageclient` supports** (`^1.91.0` for version 10), so
  Cursor and VSCodium load the extension. A newer API, such as `vscode.lm.registerMcpServerDefinitionProvider`, is
  looked up at run time.
- **The extension declares no support for untrusted and virtual workspaces** (`capabilities` in `package.json`): the
  service reads the files from disk and runs Playwright.
- **A test run is a VS Code task** (`runAsTask`, the `piwi` type of `taskDefinitions` in `package.json`).
  `tasks.onDidEndTaskProcess` gives the exit code the service needs (`piwi/commandEnded`) on every VS Code version and
  in every shell. ([Test runs as tasks](ARCHITECTURE.md#test-runs-as-tasks))
- **A default keybinding is the editor service's chord table (`packages/editor/src/keys.ts`), `ctrl+shift+alt` (`cmd`
  on macOS) with a letter VS Code's default keymap leaves free (`VSCODE_TAKEN`), acting only where `CHORD_CONTEXT`
  says, as the JetBrains plugin's do.** `packages/editor/tests/keys.test.ts` holds `contributes.keybindings` to it. ([Keybindings](ARCHITECTURE.md#keybindings))
- **A run's controls are the exception: they take the debugger's keys, only while they apply and the debugger does
  not take the key**: Stop on `!inDebugMode`, the others on `debugState != 'stopped'` (`contributes.keybindings`).
  **Pause** has no default key: a key bound for as long as a test runs takes one from the workbench.
  ([Keybindings](ARCHITECTURE.md#keybindings))
- **A new stop takes the focus only on the worker slot the person is on (the last to take the focus, or acted on: a
  control, a code action, a press, key or pick on a page, never a pointer moving; never one only watched), or while no
  other held stop's file was opened and no Step or Run to the cursor from the editor waits, `RESERVED_MS` at most; any
  other opens beside the editor in use, never over a panel. The paused page keeps a held stop, then waits as long for
  the stepped slot.** `StopsShown` decides (a refusal, `ok: false`, undoing what nothing changed since, and the stops
  shown again after it or after acting ends a wait) and `run-view.ts` opens, as in the JetBrains plugin; checked by
  `tests/run-control.test.ts` ("what the editor shows of the stops"), fed the pushes the service sends.
  ([Run control](ARCHITECTURE.md#run-control))
- **A key, or a command naming no stop, acts for a control within `RESUMED_KEY_MS` of an answer, until another stop of
  that slot opens or its run holds the slot no more, on a stop of the answered slot or on none, whatever the caret says;
  else on the stop at the caret's line; else on the only stop whose file or page the person was shown; else it asks**
  (`StopsShown.choose`, as the JetBrains plugin's `Glue.StopsShown.choose`). Checked by `tests/run-control.test.ts`.
  ([Run control](ARCHITECTURE.md#run-control))
- **One page per worker: a headless stop shows on the worker panel while it watches the stop's slot in sight, else on
  the paused page, titled after the worker too; once the panel's watch of a slot is accepted, it takes that slot's
  headless stop from the paused page** (`WorkerPanelHooks.watching`, `takeSlot`), and a held stop the panel showed goes
  back to the paused page as the panel hides or closes or its watch ends (`StopsShown.changed`,
  `WorkerPanelHooks.changed`). `tests/run-control.test.ts` checks `StopsShown`; the panels, the integration suite.
- **Every command has its concept's codicon, present in VS Code 1.91, or Piwi's own glyph from `media/piwi-icons.woff`
  (`contributes.icons`, generated: never edited by hand), or is listed as waiting for one, and a glyph has one
  meaning.** The concepts are Appendix A of `proposals/editor-ux-coherence.md`. Checked by `tests/menus.test.ts` ("the
  commands' glyphs", which lists the commands that share one); the codicon's presence in 1.91, by hand against
  `@vscode/codicons` 0.0.36.
- **One undo step per recording.** The first write of the block opens an undo stop and the later ones join it
  (`undoStopBefore: false`), so one Undo after Stop removes the block and its imports.
  ([Undo during a recording](ARCHITECTURE.md#undo-during-a-recording))
- **The outcome marks (`media/test-*.svg`), the failing and recording tints and their scrollbar marks
  (`contributes.colors`) and the held failure's arrow (`media/failure-point.svg`) restate `STATUS_COLORS`' fills**, the
  flaky, running and paused marks byte for byte the JetBrains plugin's (VS Code's running ring adds the style that
  spins it; the paused mark takes the pause bar's violet), as are the recording marks (`media/recording*.svg`), the
  tints at the alphas its color schemes blend at. Checked by `apps/application/tests/unit/status-mark-colors.test.ts`.
- **The coverage marks default to `COVERAGE_MARK_COLORS` in `@piwitests/core/coverage`**, the run and not-run marks the
  dashboard's, as do the JetBrains color schemes. Checked by `apps/application/tests/unit/coverage-mark-colors.test.ts`.

### Secrets and security

- **The API key lives in `SecretStorage`, per instance, never in a setting or a workspace file** (`piwi.apiKey <url>`,
  `apiKeySecret` in `src/connect.ts`). Workspace settings, which a repository may commit, never select another
  instance's key.
- **The choice of the desktop app and of its project stays on this machine** (`workspaceState`: `piwi.desktop`,
  `piwi.desktopProject`). Choosing the app never changes `piwi.serverUrl`, `piwi.project` or the key, so switching back
  is one pick.
- **Open in IDE never opens a file outside the workspace folders** (`resolveOpenFile` in `src/glue.ts`).
  ([Open in IDE](ARCHITECTURE.md#open-in-ide))
- **A debug link (`debug=1`) runs nothing until the person says yes in a notification, and names files, a line and a
  title, never a command.** `debugLink` checks each field and refuses one named twice, `debugFiles` follows every
  symbolic link before a file counts as the workspace's, and the service builds the run (`RunTestsArgs.debug`).
  Checked by `tests/debug-link.test.ts` and the integration suite ("Debug in my editor …").
  ([Debug in my editor](ARCHITECTURE.md#debug-in-my-editor))
- **The Send to editor endpoint listens on `127.0.0.1` only, with its token in `SecretStorage`** (`piwi.sendToken`,
  `src/send-listener.ts`). It answers only a `Host` of `127.0.0.1` or `localhost` at its port or the one a remote window
  forwards to it (`forwarded`), and every answer to a request carrying `x-piwi-editor-challenge`, whatever its route and
  status, carries `x-piwi-editor-proof` for the port the `Host` named. Checked by `tests/send-listener.test.ts`.
  ([Send to editor](ARCHITECTURE.md#send-to-editor))
- **`GET /piwi/live` lists hubs only, never a run channel's token; a remote window lists its own service's hub alone,
  at the loopback port `asExternalUri` forwards, on `127.0.0.1` as the pairing address is (`onLoopback`), once
  `piwi/hub` made the hub take it** (`liveHubsHere`). Checked by `tests/send-listener.test.ts` ("… none of the run
  channels", "lists a remote window’s own hub …").
  ([Send to editor](ARCHITECTURE.md#send-to-editor))
- **Only the pairing Piwi Picker is given saves the listener's port** (`sendPairing`): a run's pairing takes any free
  port while another window holds the saved one, and leaves it saved. Checked by `tests/send-listener.test.ts` ("keeps
  the port Piwi Picker was given …"). ([Breakpoints](ARCHITECTURE.md#breakpoints))
- **The token goes to Piwi Picker by code only once the person types the code it shows** (the notification or the
  **Piwi Picker** view, `allowPickerPairing`), with its proof, to the request `EditorPairingRequests` started for an
  extension's `Origin`;
  `…/hello` names the product and the window's folders alone. Without a saved port, a window listens on the first
  free `VSCODE_PAIRING_PORTS`, and stops at one another window of this editor holds (`takeSavedPort`, `held`).
  Checked by `tests/send-listener.test.ts` ("pairing by code", "without a pairing saved …") and the integration
  suite. ([Send to editor](ARCHITECTURE.md#send-to-editor))
- **The runs' MCP server's token lives in `SecretStorage`, one per workspace (`agentsTokenKey`), and reaches an agent
  only through the provider `piwi.runs` or the configuration the person copies, which says it holds it**
  (`keptAgentsToken`, `runsMcpConfiguration`). A token the service answers or tells (`piwi/agentsChanged`) replaces the
  one kept, and **Piwi: Reset the runs' MCP server token** asks the service for a new one (`newToken`).
  `piwi.serveRunsToAgents` off turns the server off at once (`piwi/agents`). Checked by the integration suite ("the
  runs are served to agents …").
  ([Service, lenses and credentials](ARCHITECTURE.md#service-lenses-and-credentials))
- **A stop's browser is shared with Playwright's tools only after a modal warning, each time it is asked**
  (`share` in `src/run-view.ts`, `SHARE_WARNING`), never on an agent's word.
  ([Run control](ARCHITECTURE.md#run-control))
- **A run is shared live on the team instance only from the person's command, after a modal warning the first time in
  the window** (`shareLive` in `src/run-view.ts`, `shareLiveWarning`), as the JetBrains plugin does; only a run known
  not to be shareable is asked without it, for the service to say why. Checked by `tests/run-control.test.ts` ("Share live").
- **The paused page and worker panel webviews run scripts only by the style's nonce, for picking or a live view.**
  Their documents take images from `data:` only, a live view from `blob:` too (the worker panel's bytes, `ShownImage`). Live input requires the view on and the separate Interact opt-in, and
  messages name the view they were drawn for, a stop's at a stop; a CI run's lane takes none (`ci`, `ciLaneTakes`): checked by `tests/run-control.test.ts`,
  `tests/e2e/paused-page.spec.mjs` and the integration suite. Only a change of the panel's visibility, its closing or,
  for the paused page, another stop shown in it ends or restarts its watch, never a focus change
  (`pausedPageViewChange`, checked by `tests/run-control.test.ts`).
  ([Run control](ARCHITECTURE.md#run-control))

## Workflow

From `apps/vscode/`:

```bash
npm run vscode:build              # the editor service, then the extension bundle beside it
npm run vscode:typecheck
npm run vscode:lint               # :fix to fix
npm run vscode:format             # :check to verify only
npm run vscode:test               # unit tests of the modules without the VS Code API, and of the walkthrough
xvfb-run -a npm run vscode:test:integration   # builds, then drives VS Code (downloaded to .vscode-test/) on a fixture
xvfb-run -a -s "-screen 0 1920x1200x24" npm run vscode:test:e2e   # the nightly suite, after vscode:build
npm run vscode:package            # dist/piwi.vsix
```

- **`node build.mjs` alone fails when a file of the editor service is missing from `packages/editor/dist/`**: run
  `npm run editor:build -w @piwitests/editor`, or `npm run vscode:build`, which builds the service first.
- **Changelog**: the Marketplace's Changelog tab is written at publish time from the `ide` entries of the root
  `CHANGELOG.md`, so a commit with the `ide` scope is what puts a line in it.
  ([Changelog](ARCHITECTURE.md#changelog))
- **Screenshots**: `scripts/take-screenshots.mjs` recaptures `apps/docs/public/screenshots/vscode-*.png`; run it under
  Xvfb at twice the window size. `scripts/record-loop.mjs` films the docs' recording loop. Its fixture is shared with the JetBrains plugin's script, so a change to the fixture
  means recapturing both sets. ([Screenshots](ARCHITECTURE.md#screenshots))
- **Nightly suite** (`tests/e2e/`): find elements by ARIA role and name, and clear the notification toasts before a step
  opens a menu or a hover (`clearNotifications`). ([Nightly suite](ARCHITECTURE.md#nightly-suite))
- **Integration suite** (`tests/integration/`): drive VS Code through its public commands and the API `activate`
  returns. ([Integration suite](ARCHITECTURE.md#integration-suite))

## Source map

- `src/extension.ts`: activation. Starts the service, draws its answers, implements its commands, hands the credentials,
  runs Connect.
- `src/glue.ts`: the pure half (status bar, failures view nodes, MCP configuration, open links, recorded blocks,
  Testing view tree), tested without an editor.
- `src/connect.ts`: the instance's side of **Piwi: Connect…**, and the API key's secret name.
- `src/failures-view.ts`: the **Failures** view of the **Piwi** panel.
- `src/test-explorer.ts`: Piwi's tests in VS Code's Testing view.
- `src/recording.ts`: recording a test from the editor.
- `src/send-listener.ts`: the Send to editor endpoint, and Piwi Picker's pairing by code on it.
- `src/picker-view.ts`: the **Piwi Picker** view of the pairing; `src/picker-pairing.ts`: its pure half.
- `src/debug-link.ts`: a debug link read and checked; `src/debug-from-link.ts`: the prompt, then the run.
- `src/breakpoints.ts`: the breakpoints a test run passes to the service.
- `src/run-view.ts`: the run controls (the stops, their commands, the paused page); `src/worker-panel.ts`: the worker
  panel (**Piwi: worker N**); `src/ci-view.ts`: the CI runs of the branch, read-only (the **CI Runs** view, the CI
  positions); `src/runs-view.ts`: the **Runs** view of the runs in progress; `src/run-control.ts`: their pure half.
- `walkthrough/`, `media/`: the walkthrough's steps, and the gutter icons and the execution point's arrow.
- `scripts/`: the screenshots script, and the fixture project it shares with the JetBrains plugin.
- `tests/`: the unit tests, `tests/integration/` and `tests/e2e/`.

## ARCHITECTURE.md sections

- [Service, lenses and credentials](ARCHITECTURE.md#service-lenses-and-credentials) and
  [Settings and stored state](ARCHITECTURE.md#settings-and-stored-state): `src/extension.ts`, the gutter, CodeLens, the
  credentials, the proxy, every setting and stored key.
- [Walkthrough](ARCHITECTURE.md#walkthrough), [Coverage marks](ARCHITECTURE.md#coverage-marks),
  [Failures view](ARCHITECTURE.md#failures-view), [Status bar](ARCHITECTURE.md#status-bar),
  [Testing view](ARCHITECTURE.md#testing-view): before changing what one of them shows.
- [Runs](ARCHITECTURE.md#runs): run notifications, tasks, the test at the cursor, breakpoints, the run control
  (stops, Pause, Resume, the paused page) and the code from a stop.
- [Open in IDE](ARCHITECTURE.md#open-in-ide), [Send to editor](ARCHITECTURE.md#send-to-editor) and
  [Connect](ARCHITECTURE.md#connect): the entry points from the dashboard, Piwi Picker and an instance.
- [Recording](ARCHITECTURE.md#recording): recording a test, its quick fixes, a paused test's recording, undo.
- [Keybindings](ARCHITECTURE.md#keybindings): the chords each default keymap already takes.
- [Changelog](ARCHITECTURE.md#changelog), [Screenshots](ARCHITECTURE.md#screenshots),
  [Nightly suite](ARCHITECTURE.md#nightly-suite), [Integration suite](ARCHITECTURE.md#integration-suite): publishing and
  the suites that drive a real VS Code.

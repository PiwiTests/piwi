# Desktop app: agent guide

Rules for working inside `apps/desktop/` (the Tauri shell that bundles and runs the dashboard locally). Read
[`../../AGENTS.md`](../../AGENTS.md) first for repo-wide conventions, and [`README.md`](README.md) for how the shell
works, the build prerequisites, the end-to-end tests, signing and the update channels.

The shell is a [Tauri](https://tauri.app) window around **the same built Nuxt/Nitro server** shipped as the Docker
image and `@piwitests/server`. The Rust code (`src-tauri/src/`) spawns that server as a **Node sidecar** on a loopback
port, waits for `GET /api/health`, then points the window at it through a single-use session code (`/__piwi/session?code=…`).
The installers (Windows `.msi` and `.exe`, macOS `.dmg`, Linux `.deb` / `.rpm` / `.AppImage`) are built from the same
shell and are feature-equivalent.

## Rules

- **Never fork the server.** The desktop app must keep running the unmodified built server. Anything the shell needs
  from the backend goes in `apps/application/` behind a desktop-aware guard, not into a desktop-only copy.
- **The window trusts only the sidecar it spawned.**
  - The readiness probe sends a fresh challenge, and the shell loads the session bootstrap only after `/api/health`
    answers it with the proof of the desktop token (`x-piwi-desktop-proof`, checked in constant time).
  - The shell sends the token to the sidecar only on the connection that proved it (`connect_proving_token`): the
    proof and the token request travel on one keep-alive connection, and a server that ends the connection after the
    proof gets no token on a new one.
  - When the sidecar exits, every window on its origin leaves it (`session.rs`): the main window goes to the bundled
    splash and the others close. The session bootstrap loads again only after the restarted process proves the token;
    a proof that never comes leaves the window on the splash with its status set. A load whose sidecar exited
    again, or whose supervisor gave up, after the proof passed is dropped on the thread that navigates
    (`proof_holds`), and a restart's splash text never shows a hidden window.
  - The main window may only navigate to its bundled pages and the sidecar's exact origin
    (`main_window_may_navigate` in `src-tauri/src/lib.rs`).
  - A run's window (`desktop_open_output_window`, labeled `output-<name>_<n>`) shows the dashboard's
    `/desktop/run-output` page, stays on the sidecar's origin and holds no IPC grant: the dashboard window feeds it
    over a `BroadcastChannel` (`app/utils/run-output-channel.ts`) and does what it asks there, and the page reads the
    runs' hub on its socket and through the routes, both behind the desktop token. Never give it the opener link of `window.open()`:
    on macOS the new web view then shares the main window's script handlers, and closing it drops the main window's
    IPC. A reload of the dashboard window closes none: its next page asks for them, and closes those no run of it
    shows (`desktop_close_other_output_windows`); the dashboard window's end closes all.
  - A page window (`desktop_open_page_window`, labeled `page-<run ref>-<lane>[-<page>]`, the ref checked by
    `is_run_ref` and the page by `is_lane_page_id`, its size held to `page_window_size`'s bounds) and the Runs window
    (`desktop_open_runs_window`, labeled `runs`, one window) show the dashboard's `/desktop/run-page` and
    `/desktop/runs` pages, stay on the sidecar's origin and hold no IPC grant: each page reads the runs' hub on its socket
    and through the routes, both behind the desktop token, and asks the dashboard window over the `BroadcastChannel` for a page window.
  - The IPC capability (`src-tauri/runtime-capabilities/remote.json`) is added at startup for that origin only, never
    for a port wildcard, and no capability under `src-tauri/capabilities/` grants remote content.
  - A command that turns webview input into a path or a process takes only known values: digits-only project ids,
    hexadecimal request ids, skill slugs of lowercase letters, digits and dashes, the known IDE launcher names
    (`is_known_launcher`).
- **A launch to the tray creates the main window hidden, never shows it first** (`create_main_window_hidden` in
  `lib.rs`, called by both apps, unit-tested there): GNOME on X11 does not show again a window hidden before its title
  bar was attached. On Linux, what such a window cannot keep until it shows goes through `await_first_show`.
- **A `piwi://` link only shows a page.** Anyone can send one, so the shell reads only `piwi://open/<page>` and
  `piwi://connect?instance=<origin>` (`link_page`), which shows Settings → Team instance with the origin filled in,
  never submitted, and carries no key (`connect_page`, the page reads the origin again: `connectLinkInstance`).
  The page passes `desktopPagePath` again in the window and at the session bootstrap, and a launch whose
  first argument is a link acts on no other argument (`args_to_act_on`, unit-tested in `lib.rs`). A link that comes
  after the sidecar exits waits for the next dashboard page (`SessionWindows::hold_links`), never the dying one.
- **Piwi Runner answers `piwi-runner://connect` and no other link.** It only brings the window forward (`is_connect_link`
  in `runner_app.rs`), so no host, instance or key can arrive on a link; the desktop app keeps `piwi`.
- **A new Tauri command is wired in three places**: `tauri::generate_handler!` in `src-tauri/src/lib.rs`, the
  `.commands(&[…])` list in `src-tauri/build.rs`, and an `allow-*` grant in `runtime-capabilities/remote.json`.
  Without all three, the window's `invoke` is refused at runtime; `apps/application/tests/unit/desktop-acl-consistency.test.ts`
  fails until they match.
- **Piwi Runner's commands are wired apart**: its own `generate_handler!` in `runner_app.rs` and its own grant,
  `runtime-capabilities/runner.json`. `desktop-acl-consistency.test.ts` requires the grant to equal that handler's
  commands and to hold none of the dashboard-only ones; a command both apps use is wired in both.
- **Everything binds `127.0.0.1`, behind the desktop token.** Every `/api` and `/mcp` request must present the
  per-install access token (`PIWI_DESKTOP_TOKEN`), enforced by `apps/application/server/middleware/desktop-guard.ts`
  with `@piwitests/editor/host-guard`,
  so only the app and the tools given the token (the reporter, the `piwi` commands), not other local processes or
  browser pages, can reach the bundled API. Any new desktop-only route must stay behind that guard; the one upgrade it
  takes, the runs' socket, which no middleware sees, checks the same token in `desktopRunSocketRefusal`.
- **Three routes are open without the token, and each one needs the same care** (`isOpenDesktopRoute` in
  `server/utils/desktop-access.ts`; `tests/unit/desktop-pairing.test.ts` pins the list):
  - the readiness probe, which also answers Piwi Picker's challenge with the proof that this server holds the token
    (`@piwitests/core/desktop-proof`, bound to the port it answers on) before the extension sends it;
  - Piwi Picker's pairing start, which answers only an extension's JSON request and keeps at most three waiting;
  - the pairing poll, which answers only with the secret the start gave. The token goes out once, after **Allow** in
    the window (`DesktopPickerPairingModal`), behind the guard.
- **The bundled server is the hub of every Playwright run the shell starts.** Each spawn of a test adds the hub's
  environment (`bundled_hub_env`, and `job_hub_env` for a job in a worktree): the server's `PIWI_RUN_CHANNEL` and the
  address its picks go to (`PIWI_EDITOR_SEND`), read from `GET /api/desktop/run-channel` on a connection that first
  proved the host holds the token (`connect_proving_token`), and the `PIWI_RUN_REF` the shell names the run by
  (`hub_env.rs`). Which spawns, their refs and a worktree job's editor:
  [`ARCHITECTURE.md`](ARCHITECTURE.md#runs-the-shell-starts).
- **A run nobody attends ends its ref in `-unattended`, and the server never holds its failures** (`attended_args`,
  mirrored by `desktopArgsAttended`): Flake Lab, a bisect, a lab job, a run with `--ui`, or with `--repeat-each` above
  1 unless it stops at its first failure.
- **The hub's WebSocket takes the desktop token in `hello`, and agents steer those runs only through `/mcp`, behind
  the same token** (`server/utils/mcp/run-tools.ts`), never a run nobody attends.
- **A test filter the window sends is anchored at the folder Playwright runs in before it runs.** The window writes
  each spec relative to the config's folder; `spec_filter::anchored_filters` makes it the whole path from the run's
  folder (`playwright_folder`), with its `file:` URL as an alternative on Windows, so it never takes a spec whose path
  ends as its own. `desktop_run_local_tests` and the worktree's `run_test_phase` call it; a new spawn of the window's
  filters does too. Checked by the module's tests.
- **Two routes pass on another token, each for that route alone, from a loopback host, origin and peer.**
  - An assistant answer's MCP endpoint (`POST /api/assistant/conversations/:id/mcp`) is called by the Claude Code CLI
    the server starts, with the token minted for that one answer (`presentsAssistantTurnToken` in
    `server/utils/assistant/turn-token.ts`), only while the answer runs. Anything else the CLI or a turn needs goes
    through that endpoint, never a new open route.
  - The runs the shell starts post their picks (`POST /api/desktop/runs/picks`) with the token minted for that route
    as the server starts (`desktopPicksToken`, `presentsDesktopPicksToken` in `server/utils/desktop-access.ts`), the
    one `GET /api/desktop/run-channel` names in `PIWI_EDITOR_SEND`.

  Neither the CLI nor a run's environment is ever given the desktop token (`tests/unit/assistant-claude-code.test.ts`,
  `tests/unit/desktop-runs.test.ts`), but a reproduction, a bisect step and `piwi flake`, whose reporter may predate
  `PIWI_DESKTOP_APP=prefer`: they carry the app's address and token, and `prefer` with the discovery file's path, so a
  reporter that knows it takes both from the file before a server its config names (`flake_lab_env` in `worktree.rs`).
  They also carry `PIWI_DESKTOP_KEY=1`, which marks `PIWI_API_KEY` as the app's token: a reporter or `piwi` that knows
  the marker sends it only after the server proves it holds it (`proveDesktopServer`), the same proof the discovery
  file's token gets.

- **A run a team instance asked for starts from the bundled server's launch, never from the window's words**
  (`src-tauri/src/run_target.rs`). The window names the request id alone: the shell takes the command **Run** approved,
  its folder and the request token once from `POST /api/desktop/run-target/requests/:id/launch` (shell-only,
  `isBrowserRequest`), writes the token to a private file for the reporter (`PIWI_REQUEST_TOKEN_FILE`) and deletes it
  when the run ends. It refuses a request with no arguments, a folder linked since, a folder another local or
  requested run is going in, or arguments past `REQUEST_ARGS_MAX_CHARS`. How a quit, a restart and a leftover folder
  end a requested run: [`ARCHITECTURE.md`](ARCHITECTURE.md#requested-runs).
- **A run's environment is read by the shell, never taken from the window** (`src-tauri/src/environments.rs`). The
  window names it by id (`EnvironmentPick`); the shell reads the merged run variables and the environment from its
  server, or from the team instance with the target key for the folder's team project, checks them again, sets them and
  `PIWI_ENVIRONMENT` on the process, and adds a protected environment's `--grep-invert` itself, the run's own `-G`
  kept in it, a case-sensitive `/…/` refused as core refuses it (`--grep-invert` never in `ALLOWED_FLAGS`; `validate_args` refuses an option left waiting for its value as
  the last argument, which would take the shell's); `piwi flake` refuses a protected one. `tests/unit/environments-shell.test.ts` holds it to core.
- **The instance's key lives in the OS keychain and never reaches the window**: read only while `runTargetInstance` is
  set and handed to the server after each start (`hand_kept_key`), it is forgotten on `key-revoked` only when that
  names the connected instance (`key_revoked`). The server also asks the team instance with it, for Compare with team
  instance (`server/utils/desktop-team-comparison.ts`), and the window reads the answer, never the key.
- **The discovery file is a cross-package contract.** The shell publishes `{ url, token, pid, projects }` to
  `~/.piwi/desktop.json` while it runs, rewrites it when a folder link changes (`projects` is `[{ id, path }]`, the
  linked folders), adds the bundled server as a hub (`runChannel`, `send`, `hub`, from `GET /api/desktop/run-channel`,
  `hubSince` and `runsWindow`) once the window loaded a session of a server that proved its token and takes it out as the window
  leaves the server (`publish_discovery_hub`, `withdraw_discovery_hub`, a late publish storing nothing), and deletes it
  on quit. Its readers:
  - `@piwitests/reporter`, from `src/internal/config/desktop.ts`, and its hub pick (`hub.ts`) for a run started in a
    terminal in a linked folder;
  - `@piwitests/server`'s `runs` (`packages/server/bin/runs.cjs`, `desktopHub`), which reads `url`, `token`, `pid`,
    `hubSince`, `runChannel` and `send` as the reporter does, and `runsWindow` (the window opens its Runs window for a
    `terminal-runs-` run), to hand `npx piwi runs` to the app;
  - `src-tauri/src/mcp_stdio.rs`, which resolves the app's address from it on every message;
  - the editor service (`packages/editor/src/context.ts`), which picks the project linked to the workspace;
  - the bundled server (`apps/application/server/utils/desktop-links.ts`), which reads a project's linked folder to
    read its git history locally, trusting the file only when its token is the server's own `PIWI_DESKTOP_TOKEN`.

  They ship separately, so changing the path or the shape means changing all of them; a new field is fine, since
  every reader ignores the ones it does not know.

- **`piwi-desktop mcp-stdio` is a published entry point.** The one-click setup of every MCP client (`mcp_clients.rs`)
  writes that command into the client's config on the user's machine, with no URL and no token, so the argument can
  only be added to and the bridge keeps speaking newline-delimited JSON-RPC on stdin/stdout
  ([the rest](ARCHITECTURE.md#mcp-client-configs)).
- **The token is never in a URL.** The shell asks the server for a session code on the proven connection
  (`POST /api/desktop/run-target/session-code`, shell-only), and `/__piwi/session?code=…` takes it once, within 30
  seconds, to set the cookie. A used, expired or unknown code, and the token itself, open nothing; a server that gives
  no code gets no session.
- **Each Windows installer updates from its own manifest.** The `.msi` installs per machine (admin) and reads
  `latest.json`; the NSIS `.exe` installs per user (`installMode: currentUser`, no admin) and reads `latest-nsis.json`.
  The two `tauri.updater*.conf.json` overlays and `reusable-publish-desktop.yml` keep them apart, so a per-user install
  never updates into the per-machine one.
- **The `.exe` installer and the shell share the port setting.** Its welcome page records the confirmed port in
  `installer.json` in the app data folder (the `identifier` of `tauri.conf.json`), which `adopt_installer_choices` in
  `lib.rs` moves into `settings.json` (`serverPort`); the Rust test `the_windows_installer_writes_where_the_shell_reads`
  keeps the names, the default, the range and the refused ports of `windows/installer-hooks.nsh` and `lib.rs` together.
- **The app is Piwi Desktop everywhere**: `productName`, `APP_NAME` in `lib.rs` and `DESKTOP_APP_NAME` in
  `shared/piwi-ecosystem.ts` (`apps/application/tests/unit/desktop-app-name.test.ts`). The `identifier` stays
  `io.piwitests.dashboard`: the app data folder, the settings and the installer's `PIWI_APP_DATA` derive from it.
- **Every installer upgrades an install of the former product name, Piwi Dashboard** ([how](README.md#from-piwi-dashboard-to-piwi-desktop)):
  the pinned `wix.upgradeCode`, the `.exe`'s `PIWI_REMOVE_FORMER_INSTALL` hook, the packages' `piwi-dashboard`
  relations, and the start-on-login move (`login_item.rs`, whose test holds the three to `FORMER_PRODUCT_NAME`). Never
  change `upgradeCode`; `runner.conf.json` drops all of these (`apps/runner/tests/bundle-config.test.ts`).
- **Piwi Desktop and Piwi Runner are never installed side by side.** Each `.exe` refuses while the other app is
  installed (`windows/refuse-beside.nsh`, first as the window opens and in `NSIS_HOOK_PREINSTALL`, naming no template
  define, which a function reads before the template sets it), and each `.deb` and
  `.rpm` conflicts with the other's package; the `.msi` and the `.dmg` do not check
  (`apps/runner/tests/bundle-config.test.ts`).
- **The installer art is rendered, never edited by hand**: `npm run installer-art` (`scripts/installer-art.mjs`) draws
  `src-tauri/windows/*.bmp` from the logos in `apps/application/public/`, as BMPs at the sizes the NSIS and WiX pages
  show them, and Piwi Runner's `runner-*` files (its dmg background in `src-tauri/macos/`) from its icon
  (`apps/runner/tests/bundle-config.test.ts`).
- **The `runner` cargo feature builds Piwi Runner from this crate.** It swaps the entry (`runner_app::run`), the
  product, the sidecar's script, the keychain service and the request folders' prefix, and shares the rest of
  `run_target.rs`, the window guards and the supervisor ([layout](../runner/ARCHITECTURE.md#the-shell-build)).
- **Piwi Runner is the hub of its own runs only, and never writes `~/.piwi/desktop.json`.** Its host serves the run
  channel its requested runs name, and nothing in `runner_app.rs` publishes that hub (`publish_discovery_hub`) or the
  file, so no terminal run or other tool finds it; `runner_app` compiles with and without the feature so `cargo test`
  covers both.
  Its tray shares the desktop app's rows, order and glyphs (`tray_item`, `MenuIcon`, the brand generator's
  `menu-icons/`), and its Run in background and Start on login (`background_menu_items`, `hide_to_tray`),
  with Run in background on until the person turns it off, and its window holds the same two toggles: a desktop with
  no tray host must still be able to turn it off and quit.
- **The shell's words are Piwi Runner's catalogs' `shell_` messages** (`shell_words.rs`, which embeds
  `apps/runner/locales/<code>.json`): a text a shared function shows (the tray's rows, a question before quitting or
  updating, the update dialogs) is read through `shell_words(app)`. Runner keeps the language (`ShellLanguage`,
  `desktop_get_language`, `desktop_set_language`), the desktop app keeps none, so it speaks English; the module's
  tests fail on a catalog that lacks a `shell_` message.
- **Each app bundles Node under its own name** (`NODE_SIDECAR` in `lib.rs`, `externalBin` in each config:
  `piwi-desktop-node`, `piwi-runner-node`): the `.deb` and the `.rpm` install the sidecar in `/usr/bin`, so a plain
  `node` would clash with the other app's package and the distribution's `nodejs`.
  `apps/runner/tests/bundle-config.test.ts` holds the constant and both configs together.
- **Piwi Runner updates from `latest-runner.json` alone**, one manifest keyed by installer (`windows-x86_64-msi`,
  `-nsis`, `darwin-aarch64-app`, `linux-x86_64-deb`…), written by the `manifest` job of `reusable-publish-runner.yml`
  (`apps/runner/scripts/update-manifest.mjs`); it never writes or reads `latest.json`. `runner.updater.conf.json`
  holds the desktop app's public key, and `apps/runner/tests/bundle-config.test.ts` checks both.
- **The release's file names come from `ASSET_NAME_PATTERN`** in `reusable-publish-desktop.yml` (`Piwi-Desktop_…`) and
  `reusable-publish-runner.yml` (`Piwi-Runner_…`), never from `productName`, and carry no version: the docs link
  `releases/latest/download/<file>` (`apps/application/shared/app-downloads.mjs`, held to the patterns by
  `tests/unit/app-downloads.test.ts`). The step that writes `latest-nsis.json` finds the `.exe` by that pattern, and
  Piwi Runner's `apps/runner/scripts/release-files.mjs` renders it to name the files the job uploads.
- **Front-end code that behaves differently inside the shell** uses `useIsDesktop` and the helpers of
  `packages/run-ui/app/composables/useTauri.ts` (`tauriCore`, `tauriEvent`), and the `app/components/desktop/` cards: do not sniff
  user agents.
- **The sidecar layout** (`src-tauri/binaries/piwi-desktop-node-<triple>`, Runner's `piwi-runner-node-<triple>`,
  `src-tauri/resources/app-server/.output/`) is what the packaging scripts and CI (`reusable-publish-desktop.yml`, `reusable-e2e-desktop.yml`) expect; changing it means
  updating both.
- **Commit scope**: `app` for a desktop feature whose code lands in the shared `apps/application/` server or UI (where
  backend work goes, behind a desktop guard: the common case), `desktop` for a change confined to this directory (the
  shell and its scripts), and `ci` for CI-only. All three are valid commitlint scopes.

## Commands

From `apps/desktop/`:

```bash
npm run fetch-node   # download the Node sidecar binary for this platform
npm run stage        # stage the built server (npm run app:build in apps/application first) into src-tauri/resources
npm run dev          # tauri dev — run the shell against a staged server
npm run build        # produce the platform installer
npm run installer-art # render the Windows installers' artwork (needs the root's npm ci)
npm run e2e          # Playwright smoke test of the shell integration
cargo test --manifest-path src-tauri/Cargo.toml   # the shell's Rust unit tests
```

`build.rs` runs `tauri-build`, which copies the Node sidecar, the staged server and the app icons into the bundle and
fails when any of them is missing. So `cargo test` needs `fetch-node`, `stage` and
`npx tauri icon ../application/public/logo.svg` to have run first; `reusable-e2e-desktop.yml` does all three before it
runs the tests.
The keychain tests in `run_target.rs` (`keychain_tests`) return at once unless `PIWI_SECRET_SERVICE_TEST` is set: they
write to the real keychain. The workflow's `keychain` job runs them on Linux against GNOME Keyring and greps their
count, so renaming one means editing it there too.

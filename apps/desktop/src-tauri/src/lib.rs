// Piwi Desktop shell.
//
// This wraps the *same* Nuxt/Nitro server that ships as the Docker image and the
// `@piwitests/server` npm package. On launch it:
//   1. resolves a per-user data directory (OS app-data dir, survives updates),
//   2. spawns the bundled server as a Node sidecar on a private loopback port,
//   3. waits for `GET /api/health` to return 200 (i.e. the DB has migrated),
//   4. points the window at the local server via a one-time token bootstrap.
// A tray icon offers "run in background" (keep serving after the window closes)
// and "start on login". Everything binds 127.0.0.1 — nothing is exposed to the
// network.

mod environments;
mod folder_search;
mod hub_env;
mod ide_launcher;
mod inspect;
mod login_item;
mod interrupt;
mod mcp_clients;
mod mcp_stdio;
mod private_fs;
mod repro;
mod run_target;
mod run_variables;
mod runner;
mod session;
mod shell_words;
mod spec_filter;
#[cfg(windows)]
mod taskbar_win;
mod updates;
mod worktree;

use shell_words::{desktop_get_language, desktop_set_language};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::json;
use tauri::menu::{
    CheckMenuItemBuilder, IconMenuItem, IconMenuItemBuilder, MenuBuilder, MenuItemBuilder,
};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::async_runtime::Receiver;
use tauri::window::{ProgressBarState, ProgressBarStatus};
use tauri::{AppHandle, Emitter as _, Manager, RunEvent, WindowEvent};

use tauri_plugin_autostart::MacosLauncher;
use tauri_plugin_deep_link::DeepLinkExt as _;
use tauri_plugin_autostart::ManagerExt as _;
use tauri_plugin_dialog::{DialogExt as _, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_notification::NotificationExt as _;
use tauri_plugin_opener::OpenerExt as _;
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt as _;
use tauri_plugin_store::StoreExt as _;
use tauri_plugin_window_state::{AppHandleExt as _, StateFlags};

use environments::{desktop_environment_run_settings, desktop_team_environments};
use inspect::{desktop_find_importable_runs, desktop_inspect_folder};
use mcp_clients::{
    desktop_mcp_clients, desktop_mcp_connect, desktop_mcp_disconnect, desktop_mcp_reveal, desktop_skills_read,
    desktop_skills_write,
};
use updates::{
    desktop_check_update, desktop_get_release_notes, desktop_get_update_settings, desktop_install_update,
    desktop_restart_app, desktop_set_update_notification,
};
use runner::{
    desktop_check_local_env, desktop_check_local_specs, desktop_check_project_folder, desktop_folder_projects,
    desktop_get_project_link, desktop_local_runs, desktop_pick_folder, desktop_pick_import_files, desktop_run_local_tests,
    desktop_set_project_link, desktop_stop_local_tests, desktop_suggest_project_folders,
};
use repro::desktop_run_repro;
use run_target::{
    desktop_find_request_folders, desktop_forget_run_target, desktop_keep_run_target_key, desktop_link_request_folder,
    desktop_link_team_project, desktop_request_folders, desktop_run_requested_tests, desktop_unlink_request_folder,
};
use worktree::{
    desktop_bisect_here, desktop_flake_lab_here, desktop_flake_lab_job, desktop_reproduce_here,
};

pub(crate) const STORE_FILE: &str = "settings.json";
const RUN_BG_KEY: &str = "runInBackground";
/// Settings key: whether the main window is maximized. Until the window-state
/// plugin has saved a state, the window opens maximized unless this is false.
const WINDOW_MAXIMIZED_KEY: &str = "windowMaximized";
/// What the window-state plugin saves and restores of each window: everything
/// but visibility, which Run in background and `--hidden` decide, and full
/// screen, which a window hidden at login or a new trace window should not open in.
const WINDOW_STATE_FLAGS: StateFlags =
    StateFlags::all().difference(StateFlags::VISIBLE.union(StateFlags::FULLSCREEN));

/// The key the window-state plugin keeps a window's state under: the
/// dashboard window's own, and one for each kind of window opened at run time
/// (`aux-<n>`, `output-<name>_<n>`, `page-<run>-<lane>[-<page>]`), so the next
/// one opens where the last was.
fn window_state_key(label: &str) -> &str {
    if label.starts_with("aux-") {
        "aux"
    } else if label.starts_with(PAGE_WINDOW_PREFIX) {
        "page"
    } else if output_window_name(label).is_some() {
        "output"
    } else {
        label
    }
}
/// How long the splash waits for the server before it says the start is slow; it keeps waiting after.
const READY_TIMEOUT_SECS: u64 = 60;
/// The splash's status line once the server takes longer than `READY_TIMEOUT_SECS`.
const SPLASH_SLOW: &str =
    "The local server is taking longer than usual to start. Still waiting: the window opens the dashboard once it is up.";
/// The splash's status line while the server restarts.
const SPLASH_RESTARTING: &str = "The local server stopped. Restarting it: the window opens the dashboard again once it is up.";
/// The splash's status line once the supervisor stopped restarting the server.
const SPLASH_STOPPED: &str =
    "The local server stopped and could not be restarted. Quit and relaunch, or open the logs from the tray.";
/// How the wait for the server's proof paces itself.
const PROOF_PACE: session::ProofPace = session::ProofPace {
    slow_after: Duration::from_secs(READY_TIMEOUT_SECS),
    poll: Duration::from_millis(250),
    slow_poll: Duration::from_millis(1000),
};
/// Backoff before each auto-restart of a crashed server, capped at the last value.
const RESTART_BACKOFFS_SECS: [u64; 4] = [1, 2, 4, 8];
/// Stop auto-restarting once the server has crashed this many times inside
/// `RESTART_WINDOW_SECS` — a tight crash-loop is a real fault, not a transient one.
const MAX_RESTARTS_IN_WINDOW: u32 = 5;
const RESTART_WINDOW_SECS: u64 = 60;
/// The loopback port the server takes unless the settings name another
/// (`SERVER_PORT_KEY`). Either way, a port already in use makes the server fall
/// back to a free one (see `pick_port`). The Windows installer offers the same
/// default (`windows/installer-hooks.nsh`).
const DEFAULT_PORT: u16 = 3000;
/// The lowest port a user may choose: the ones below are privileged on Linux.
const MIN_PORT: u16 = 1024;
/// The ports from `MIN_PORT` up that browsers and Node's `fetch` refuse to
/// connect to (the Fetch standard's bad ports): the window could not load the
/// dashboard there, nor the reporter send to it.
const BAD_PORTS: [u16; 19] = [
    1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697,
    10080,
];
/// Settings key: the port the server listens on from the next start.
const SERVER_PORT_KEY: &str = "serverPort";
/// Settings key: the days of runs the server's nightly sweep keeps from the next
/// start (`PIWI_RETENTION_DAYS`, 0 keeps them all). Absent until the user picks
/// one, and the server then follows the environment the app was started in.
const RETENTION_DAYS_KEY: &str = "retentionDays";
/// The longest retention a user may choose: a hundred years.
const MAX_RETENTION_DAYS: u32 = 36_500;
/// File the Windows installer leaves in the app data folder with the port the
/// user confirmed on its welcome page (`{ "serverPort": <port> }`); the next
/// start moves it into the settings (`adopt_installer_choices`).
const INSTALLER_CHOICES_FILE: &str = "installer.json";
/// Home-relative location of the file the Playwright reporter — and this app's
/// own MCP stdio bridge — read to find this app: `~/.piwi/desktop.json` (see
/// `write_discovery_file`).
pub(crate) const DISCOVERY_DIR: &str = ".piwi";
pub(crate) const DISCOVERY_FILE: &str = "desktop.json";

/// Holds the running Node sidecar so it can be stopped cleanly on quit.
#[derive(Default)]
struct ServerProcess(Mutex<Option<CommandChild>>);

/// Set true when the app is intentionally shutting down, so the server
/// supervisor treats the deliberate `kill()` on quit as expected and does not
/// restart the server it is about to stop.
struct ShuttingDown(Arc<AtomicBool>);

/// Set once the supervisor stopped restarting the server: the readiness wait ends then.
#[derive(Default)]
pub(crate) struct ServerGaveUp(AtomicBool);

/// Shared "keep serving after the window closes" flag (tray toggle + close handler).
pub(crate) struct RunInBackground(Arc<AtomicBool>);

impl RunInBackground {
    /// The flag as last saved, or `default` until the person chose.
    pub(crate) fn from_saved(app: &AppHandle, default: bool) -> Self {
        let saved = app
            .store(STORE_FILE)
            .ok()
            .and_then(|s| s.get(RUN_BG_KEY))
            .and_then(|v| v.as_bool());
        RunInBackground(Arc::new(AtomicBool::new(saved.unwrap_or(default))))
    }

    pub(crate) fn is_on(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// The tray's Run in background and Start on login, kept checked as the settings stand whichever side changes them:
/// the tray or the window.
struct BackgroundMenu {
    run_bg: tauri::menu::CheckMenuItem<tauri::Wry>,
    login: tauri::menu::CheckMenuItem<tauri::Wry>,
}

/// Event the shell sends the windows when Run in background or Start on login changes, with both as they stand
/// (`BackgroundSettings`), so a window shows what the tray set.
const BACKGROUND_SETTINGS_EVENT: &str = "piwi:background-settings";

#[derive(Clone, serde::Serialize)]
struct BackgroundSettings {
    run_in_background: bool,
    start_on_login: bool,
}

fn announce_background_settings(app: &AppHandle) {
    let _ = app.emit(
        BACKGROUND_SETTINGS_EVENT,
        BackgroundSettings {
            run_in_background: app.try_state::<RunInBackground>().is_some_and(|s| s.is_on()),
            start_on_login: app.autolaunch().is_enabled().unwrap_or(false),
        },
    );
}

/// Turn Run in background on or off, save the choice, and check the tray's item to match.
pub(crate) fn set_run_in_background(app: &AppHandle, enabled: bool) {
    if let Some(state) = app.try_state::<RunInBackground>() {
        state.0.store(enabled, Ordering::SeqCst);
    }
    if let Ok(store) = app.store(STORE_FILE) {
        store.set(RUN_BG_KEY, json!(enabled));
        let _ = store.save();
    }
    if let Some(menu) = app.try_state::<BackgroundMenu>() {
        let _ = menu.run_bg.set_checked(enabled);
    }
    announce_background_settings(app);
}

/// Turn Start on login on or off, and check the tray's item as the system now holds it.
pub(crate) fn set_start_on_login(app: &AppHandle, enabled: bool) -> Result<(), String> {
    let mgr = app.autolaunch();
    let result = if enabled { mgr.enable() } else { mgr.disable() }.map_err(|e| e.to_string());
    if let Some(menu) = app.try_state::<BackgroundMenu>() {
        let _ = menu.login.set_checked(mgr.is_enabled().unwrap_or(false));
    }
    announce_background_settings(app);
    result
}

/// The tray's Run in background and Start on login, checked as they stand.
pub(crate) fn background_menu_items(
    app: &tauri::App,
) -> tauri::Result<(tauri::menu::CheckMenuItem<tauri::Wry>, tauri::menu::CheckMenuItem<tauri::Wry>)> {
    let run_bg = app.try_state::<RunInBackground>().is_some_and(|s| s.is_on());
    let words = shell_words::shell_words(app.handle());
    let run_bg_item = CheckMenuItemBuilder::with_id(TRAY_RUN_BG_ID, words.say("runner_runInBackground", &[]))
        .checked(run_bg)
        .build(app)?;
    let login_item = CheckMenuItemBuilder::with_id(TRAY_START_ON_LOGIN_ID, words.say("runner_startOnLogin", &[]))
        .checked(app.autolaunch().is_enabled().unwrap_or(false))
        .build(app)?;
    app.manage(BackgroundMenu {
        run_bg: run_bg_item.clone(),
        login: login_item.clone(),
    });
    Ok((run_bg_item, login_item))
}

/// Says the tray's Run in background and Start on login again, in the shell's language now.
pub(crate) fn relabel_background_menu(app: &AppHandle) {
    if let Some(menu) = app.try_state::<BackgroundMenu>() {
        let words = shell_words::shell_words(app);
        let _ = menu.run_bg.set_text(words.say("runner_runInBackground", &[]));
        let _ = menu.login.set_text(words.say("runner_startOnLogin", &[]));
    }
}

/// The glyph of a row of the tray's menu, the same in Piwi Desktop and Piwi Runner: the Piwi mark for the app, else
/// the dashboard's icon for the row's concept, drawn by the brand asset generator (`menu-icons/`).
#[derive(Clone, Copy)]
pub(crate) enum MenuIcon {
    App,
    ShowStop,
    StopRun,
    Agents,
    Connection,
    Update,
    Folder,
    Logs,
    Quit,
}

impl MenuIcon {
    fn png(self) -> &'static [u8] {
        match self {
            MenuIcon::App => include_bytes!("../menu-icons/piwi.png"),
            MenuIcon::ShowStop => include_bytes!("../menu-icons/show-stop.png"),
            MenuIcon::StopRun => include_bytes!("../menu-icons/stop-run.png"),
            MenuIcon::Agents => include_bytes!("../menu-icons/agents.png"),
            MenuIcon::Connection => include_bytes!("../menu-icons/connection.png"),
            MenuIcon::Update => include_bytes!("../menu-icons/update.png"),
            MenuIcon::Folder => include_bytes!("../menu-icons/folder.png"),
            MenuIcon::Logs => include_bytes!("../menu-icons/logs.png"),
            MenuIcon::Quit => include_bytes!("../menu-icons/quit.png"),
        }
    }
}

/// A row of the tray's menu with its glyph; a glyph that cannot be read leaves the row without one.
pub(crate) fn tray_item<R: tauri::Runtime, M: Manager<R>>(
    app: &M,
    id: &str,
    text: &str,
    icon: MenuIcon,
) -> tauri::Result<IconMenuItem<R>> {
    let builder = IconMenuItemBuilder::with_id(id, text);
    match tauri::image::Image::from_bytes(icon.png()) {
        Ok(image) => builder.icon(image),
        Err(_) => builder,
    }
    .build(app)
}

/// Ids of the tray's Run in background and Start on login (`background_menu_items`).
pub(crate) const TRAY_RUN_BG_ID: &str = "run_bg";
pub(crate) const TRAY_START_ON_LOGIN_ID: &str = "autostart";

/// Flip Run in background from the tray.
pub(crate) fn toggle_run_in_background(app: &AppHandle) {
    let next = !app.try_state::<RunInBackground>().is_some_and(|s| s.is_on());
    set_run_in_background(app, next);
}

/// Flip Start on login from the tray.
pub(crate) fn toggle_start_on_login(app: &AppHandle) {
    let enabled = app.autolaunch().is_enabled().unwrap_or(false);
    let _ = set_start_on_login(app, !enabled);
}

/// Hide the main window instead of closing it while Run in background is on: the app stays in the tray. Returns
/// whether it hid the window.
pub(crate) fn hide_to_tray(window: &tauri::Window) -> bool {
    let keep = window.try_state::<RunInBackground>().is_some_and(|s| s.is_on());
    if keep {
        let _ = window.hide();
    }
    keep
}

/// Set once the user agrees to quit with local test runs still going. The
/// confirmed close reaches the close handler as a fresh request, and this is
/// what tells it apart from the one the user made.
#[derive(Default)]
struct QuitConfirmed(AtomicBool);

/// The user's data directory — used by the "Open data folder" tray item.
struct DataDir(PathBuf);

/// The reporter discovery file, removed on quit so it never outlives the server.
struct DiscoveryFile(PathBuf);

/// What the discovery file names of the bundled server as a hub (`discovery_hub_fields`), once its session loaded;
/// none while no server that proved its token runs. Held, with the file's writes, under one lock.
#[derive(Default)]
struct DiscoveryHub(Mutex<HeldHub>);

/// The hub fields of the discovery file, and the count of the publishes and withdrawals that set them: a publish whose
/// answer comes after a later one stores nothing.
#[derive(Default)]
struct HeldHub {
    generation: u64,
    fields: Option<serde_json::Value>,
}

/// The server log path, shared so the webview error bridge (`desktop_log`) can
/// append to the *same* `logs/server.log` the server sidecar writes to — a
/// webview is a separate process whose console never reaches the sidecar's stdout.
struct LogFile(PathBuf);

/// Whether this launch enabled debug mode (`--devtools` / `PIWI_DEBUG`), so the
/// aux-window opener can mirror the main window and open the inspector too.
struct DebugMode(bool);

/// Archives handed to the app by the OS (drag onto the dock icon, "Open with",
/// a second launch with file arguments) that the dashboard has not collected
/// yet. The shell only ever queues and pokes; the dashboard drains the queue
/// over IPC, so a poke fired before the webview listens is never lost.
#[derive(Default)]
struct PendingOpenFiles(Mutex<Vec<String>>);

/// The files the app opens: Playwright archives (`.zip`) and Piwi Picker's
/// bug reports (`.piwibug`). The dashboard tells them apart by their content.
const OPENED_EXTENSIONS: [&str; 2] = [".zip", ".piwibug"];

fn is_opened_file(path: &str) -> bool {
    let lower = path.to_lowercase();
    OPENED_EXTENSIONS.iter().any(|ext| lower.ends_with(ext))
}

/// Keep only arguments that are real files the app opens; relative paths are
/// resolved against the directory the launching process ran from.
fn collect_open_args<'a>(args: impl Iterator<Item = &'a str>, cwd: Option<&Path>) -> Vec<String> {
    args.filter(|a| is_opened_file(a))
        .filter_map(|a| {
            let p = PathBuf::from(a);
            let abs = if p.is_absolute() { p } else { cwd?.join(p) };
            abs.is_file().then(|| abs.to_string_lossy().to_string())
        })
        .collect()
}

fn queue_open_files(app: &tauri::AppHandle, paths: Vec<String>) {
    if paths.is_empty() {
        return;
    }
    if let Some(state) = app.try_state::<PendingOpenFiles>() {
        state.0.lock().unwrap().extend(paths);
        let _ = app.emit("piwi:open-files", ());
    }
}

/// Drain the queue of archives the OS asked this app to open.
#[tauri::command]
fn desktop_take_pending_open_files(app: tauri::AppHandle) -> Vec<String> {
    app.try_state::<PendingOpenFiles>()
        .map(|s| std::mem::take(&mut *s.0.lock().unwrap()))
        .unwrap_or_default()
}

/// The scheme of the links into the app, registered with the OS by the
/// installers (`plugins.deep-link` in `tauri.conf.json`).
const LINK_SCHEME: &str = "piwi";

/// The dashboard page where the person connects the app to a team instance.
const TEAM_INSTANCE_PAGE: &str = "/settings/team-instance";

/// The app-relative page (path and query) a link shows, `None` for any other
/// URL: `piwi://open/<page>` shows `<page>`, and `piwi://connect` the team
/// instance's settings ([`connect_page`]). The page and the session bootstrap
/// check it again (`desktopPagePath`), so it never leaves the dashboard.
fn link_page(url: &tauri::Url) -> Option<String> {
    if url.scheme() != LINK_SCHEME {
        return None;
    }
    let host = url.host_str()?;
    if host.eq_ignore_ascii_case("connect") {
        return connect_page(url);
    }
    if !host.eq_ignore_ascii_case("open") {
        return None;
    }
    let path = if url.path().is_empty() { "/" } else { url.path() };
    if !path.starts_with('/') {
        return None;
    }
    Some(match url.query() {
        Some(query) => format!("{path}?{query}"),
        None => path.to_string(),
    })
}

/// The page a `piwi://connect?instance=<origin>` link shows: the team
/// instance's settings with the address filled in (`connect`), which the person
/// checks and connects to through the device flow. The link connects nothing
/// and carries no key. Without `instance`, the page with an empty address;
/// `None` for a link whose `instance` is not an origin ([`instance_origin`]),
/// that names it twice, or that has a path, a port or credentials of its own.
fn connect_page(url: &tauri::Url) -> Option<String> {
    if !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
        return None;
    }
    if !matches!(url.path(), "" | "/") {
        return None;
    }
    let mut instances = url.query_pairs().filter(|(name, _)| name == "instance").map(|(_, value)| value);
    let Some(instance) = instances.next() else {
        return Some(TEAM_INSTANCE_PAGE.to_string());
    };
    if instances.next().is_some() {
        return None;
    }
    let origin = instance_origin(&instance)?;
    let mut page = tauri::Url::parse("http://page.invalid").expect("a valid URL");
    page.set_path(TEAM_INSTANCE_PAGE);
    page.query_pairs_mut().append_pair("connect", &origin);
    Some(format!("{}?{}", page.path(), page.query().unwrap_or_default()))
}

/// The origin of a team instance's address: `http` or `https`, a host, no
/// credentials, no path past `/`, no query and no fragment. `None` for any
/// other text.
fn instance_origin(text: &str) -> Option<String> {
    if text.len() > 500 || text.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let url = tauri::Url::parse(text).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    Some(url.origin().ascii_serialization())
}

/// The page a link asked for while the dashboard page could not open it: the
/// session bootstrap opens it (`bootstrap_url`), or the page takes it once it
/// listens (`desktop_take_linked_page`). From then on, until the window loads
/// another document, the window opens a link's page itself. While the session
/// is not live, a link waits and no page takes it.
#[derive(Default)]
struct LinkedPage(Mutex<LinkedPageInner>);

#[derive(Default)]
struct LinkedPageInner {
    page_listens: bool,
    waiting: Option<String>,
}

impl LinkedPage {
    /// Keep `page` until the dashboard page can open it: `false` while it
    /// listens and the session is `live`, when the window opens it instead.
    /// The last link wins.
    fn hold(&self, page: &str, live: impl FnOnce() -> bool) -> bool {
        let mut inner = self.0.lock().unwrap();
        if inner.page_listens && live() {
            return false;
        }
        inner.waiting = Some(page.to_string());
        true
    }

    /// The page a link asked for so far, for the session bootstrap to open.
    fn take_waiting(&self) -> Option<String> {
        self.0.lock().unwrap().waiting.take()
    }

    /// The dashboard page listens: the page a link asked for so far, if any.
    /// Links that come after go to the window. A page that asks while the
    /// session is not `live` belongs to a sidecar that exited: it gets
    /// nothing, and links keep waiting.
    fn take_as_page_listens(&self, live: impl FnOnce() -> bool) -> Option<String> {
        let mut inner = self.0.lock().unwrap();
        if !live() {
            return None;
        }
        inner.page_listens = true;
        inner.waiting.take()
    }

    /// The window loads another document, or the sidecar the page belongs to exits: links wait until the next
    /// dashboard page listens.
    fn page_unloads(&self) {
        self.0.lock().unwrap().page_listens = false;
    }
}

/// The page a link asked for while the dashboard page loaded. From now on, the
/// window hears of each link (`OPEN_PAGE_EVENT`).
#[tauri::command]
fn desktop_take_linked_page(app: tauri::AppHandle) -> Option<String> {
    app.try_state::<LinkedPage>().and_then(|linked| linked.take_as_page_listens(|| session_is_live(&app)))
}

/// Whether the dashboard window's session is live (`session::Session::is_live`).
fn session_is_live(app: &AppHandle) -> bool {
    app.try_state::<session::Session>().is_some_and(|session| session.is_live())
}

/// The command-line arguments the app acts on: all of them, or only its own
/// name when the first is a `piwi:` link. Windows hands a link over as `"%1"`,
/// so a launcher that leaves a `"` in it unescaped splits the link into
/// arguments of its choosing (a file to open, `--devtools`).
fn args_to_act_on(args: Vec<String>) -> Vec<String> {
    let scheme = format!("{LINK_SCHEME}:");
    let launched_by_link = args
        .get(1)
        .and_then(|first| first.get(..scheme.len()))
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(&scheme));
    if launched_by_link {
        args.into_iter().take(1).collect()
    } else {
        args
    }
}

/// Show the dashboard window at `path`, an app-relative page
/// (`app/plugins/desktop-open-page.client.ts`).
fn show_page(app: &AppHandle, path: &str) {
    if let Some(w) = app.get_webview_window("main") {
        bring_to_front(&w);
    }
    let _ = app.emit_to("main", OPEN_PAGE_EVENT, path);
}

/// Open the page of the last `piwi://open/…` link of `urls`: the window comes
/// forward, and shows the page now or as the dashboard loads.
fn open_links(app: &AppHandle, urls: &[tauri::Url]) {
    // On macOS the files the app opens come through here too, as `file:` URLs.
    if !urls.iter().any(|url| url.scheme() == LINK_SCHEME) {
        return;
    }
    let Some(page) = urls.iter().rev().find_map(link_page) else {
        if let Some(log) = app.try_state::<LogFile>() {
            append_log(&log.0, &format!("ignored a {LINK_SCHEME}:// link that opens no page"));
        }
        return;
    };
    open_page(app, &page);
}

/// Show the dashboard window at `page`, an app-relative page: now, or as the dashboard loads while its session is not
/// live (`LinkedPage`).
fn open_page(app: &AppHandle, page: &str) {
    let held = app.try_state::<LinkedPage>().is_some_and(|linked| linked.hold(page, || session_is_live(app)));
    if held {
        if let Some(w) = app.get_webview_window("main") {
            bring_to_front(&w);
        }
    } else {
        show_page(app, page);
    }
}

/// The URL that signs the window in to the server (`/__piwi/session`) with the
/// single-use session `code`, then shows `page`, or the home page. The access
/// token is never in it.
fn bootstrap_url(port: u16, code: &str, page: Option<&str>) -> String {
    let mut url = tauri::Url::parse(&format!("http://127.0.0.1:{port}/__piwi/session")).expect("a valid URL");
    url.query_pairs_mut().append_pair("code", code);
    if let Some(page) = page {
        url.query_pairs_mut().append_pair("to", page);
    }
    url.to_string()
}

/// Two ambient signals share the tray tooltip — the unread notification count,
/// which the shell keeps (`update_unread`), and the live progress of local test
/// runs, which the dashboard drives — so they are held in one place and
/// composed together instead of overwriting each other.
/// The badge (dock/taskbar) still tracks unread only; run progress goes to the
/// taskbar/Dock progress bar and the window title (see `desktop_set_run_progress`).
#[derive(Default)]
struct TrayStatus(Mutex<TrayStatusInner>);

#[derive(Default)]
struct TrayStatusInner {
    /// Unread notifications raised while the window was hidden/unfocused.
    unread: u32,
    /// The first line of the most recent such notification, shown with the count.
    activity: Option<String>,
    /// Label of the local run(s) currently in flight, e.g. "Running 7/12…".
    progress: Option<String>,
    /// Whether the run progress last showed a failed end (`is_failed_end`).
    run_failed: bool,
}

/// The name the app goes by in its windows, tray, taskbar, questions and notifications, the one the dashboard and Piwi
/// Picker use (`ECOSYSTEM_PIECES`' `app` in `apps/application/shared/piwi-ecosystem.ts`), and the installed product's
/// (`productName` in `tauri.conf.json`), which the Start menu, the Dock and the app list show.
pub(crate) const APP_NAME: &str = "Piwi Desktop";
const TRAY_TOOLTIP_IDLE: &str = "Piwi Desktop (click to open)";
/// The window's resting title (matches `tauri.conf.json`); run progress prefixes
/// it while a run is active and it is restored when the run ends.
const MAIN_WINDOW_TITLE: &str = APP_NAME;

/// Compose the tray tooltip from the ambient signals. An active run leads; the
/// unread count follows; the free-form notification status line shows only
/// alongside an unread count and only when no run is in flight to show instead.
fn compose_tooltip(unread: u32, activity: Option<&str>, progress: Option<&str>) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(p) = progress.filter(|s| !s.is_empty()) {
        parts.push(p.to_string());
    }
    if unread > 0 {
        parts.push(format!("{unread} unread"));
        if progress.is_none() {
            if let Some(s) = activity.filter(|s| !s.is_empty()) {
                parts.push(s.to_string());
            }
        }
    }
    if parts.is_empty() {
        TRAY_TOOLTIP_IDLE.to_string()
    } else {
        format!("{APP_NAME} — {}", parts.join(" — "))
    }
}

/// Re-render the tray tooltip from the current `TrayStatus`. Called on the main
/// thread by whichever signal changed.
fn refresh_tray_tooltip(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<TrayStatus>() else {
        return;
    };
    let tooltip = {
        let inner = state.0.lock().unwrap();
        compose_tooltip(inner.unread, inner.activity.as_deref(), inner.progress.as_deref())
    };
    if let Some(tray) = app.tray_by_id("main") {
        let _ = tray.set_tooltip(Some(tooltip));
    }
}

/// Ambient unread status: an unread count on the dock/taskbar badge (where the
/// platform supports one) and the tray tooltip, with the first line of the
/// latest notification. Every notification shown while the dashboard window is
/// not in front counts (`show_notification`); focusing the window clears it.
/// Badge and tray belong on the main thread on every platform.
fn update_unread(app: &AppHandle, update: impl FnOnce(&mut TrayStatusInner) + Send + 'static) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(state) = handle.try_state::<TrayStatus>() else {
            return;
        };
        let count = {
            let mut inner = state.0.lock().unwrap();
            let before = (inner.unread, inner.activity.clone());
            update(&mut inner);
            if (inner.unread, inner.activity.clone()) == before {
                return;
            }
            inner.unread
        };
        if let Some(w) = handle.get_webview_window("main") {
            // Unsupported platforms (Windows) reject the call — that's fine,
            // the tray tooltip still carries the count.
            let _ = w.set_badge_count(if count > 0 { Some(count as i64) } else { None });
        }
        refresh_tray_tooltip(&handle);
    });
}

/// Count one more unread notification, `status` its first line.
fn note_unread(app: &AppHandle, status: String) {
    update_unread(app, move |inner| {
        inner.unread += 1;
        inner.activity = Some(status).filter(|s| !s.is_empty());
    });
}

/// The user is looking: no unread notification left.
fn clear_unread(app: &AppHandle) {
    update_unread(app, |inner| {
        inner.unread = 0;
        inner.activity = None;
    });
}

/// Whether the run progress shows a failed end: the dashboard's "Run failed"
/// flash once the last run ended, `error` without `failing`. A run still going
/// sends `error` with `failing` as soon as an attempt fails, a flaky one too.
fn is_failed_end(state: &str, failing: bool) -> bool {
    state == "error" && !failing
}

/// Whether the run progress just turned to a failed end, which asks for the
/// user's attention once, however often the dashboard repeats it.
fn run_newly_failed(was_failed_end: bool, state: &str, failing: bool) -> bool {
    is_failed_end(state, failing) && !was_failed_end
}

/// Map the dashboard's run state to a taskbar/Dock progress-bar status. Any
/// unrecognised value (including "none") clears the bar.
fn progress_bar_status(state: &str) -> Option<ProgressBarStatus> {
    match state {
        "normal" => Some(ProgressBarStatus::Normal),
        "indeterminate" => Some(ProgressBarStatus::Indeterminate),
        "paused" | "interrupted" => Some(ProgressBarStatus::Paused),
        "error" => Some(ProgressBarStatus::Error),
        _ => None,
    }
}

/// The dashboard's outcome palette (`STATUS_COLORS` in
/// `apps/application/shared/status-colors.ts`) as the tray dot draws it;
/// `status-mark-colors.test.ts` holds these to it.
const DOT_FAILED: (u8, u8, u8) = (244, 63, 94); // rose-500
const DOT_PASSED: (u8, u8, u8) = (16, 185, 129); // emerald-500
const DOT_RUNNING: (u8, u8, u8) = (59, 130, 246); // blue-500
const DOT_INTERRUPTED: (u8, u8, u8) = (100, 116, 139); // slate-500
/// A run that waits for you at a stop: the pause bar's own violet.
const DOT_PAUSED: (u8, u8, u8) = (124, 58, 237); // violet-600

/// The colour of the status dot drawn on the tray icon (all platforms) and the
/// taskbar overlay icon (Windows) for a run state, or `None` when the run is
/// idle and the app's own icon should show instead. A determinate `normal` at
/// 100% is the finished-pass flash (passed); a running `normal` is the running
/// color, or the failed one while `failing` (a test has failed so far); a run
/// that waits at a stop (`paused`) is the pause bar's violet, and an
/// interrupted run's flash (`interrupted`) the palette's slate.
fn status_dot_color(state: &str, fraction: Option<f64>, failing: bool) -> Option<(u8, u8, u8)> {
    match state {
        "error" => Some(DOT_FAILED),
        "paused" => Some(DOT_PAUSED),
        "interrupted" => Some(DOT_INTERRUPTED),
        "normal" | "indeterminate" if failing => Some(DOT_FAILED),
        "normal" if fraction.is_some_and(|f| f >= 1.0) => Some(DOT_PASSED),
        "normal" | "indeterminate" => Some(DOT_RUNNING),
        _ => None, // none / unknown — restore the app icon
    }
}

/// Draw a filled, 1px anti-aliased circle in `color` on a transparent square as
/// raw RGBA — a small status dot for the tray/overlay icon. Kept dependency-free
/// (no image crate) since the shape is trivial; the taskbar/Dock bar and the
/// tooltip carry the exact fraction, so the dot only needs to convey state.
fn render_status_dot(color: (u8, u8, u8), size: u32) -> Vec<u8> {
    let (r, g, b) = color;
    let n = size as f32;
    let center = n / 2.0;
    // A small margin so the dot is not clipped at the icon's edge.
    let radius = center - n * 0.08;
    let mut rgba = Vec::with_capacity((size * size * 4) as usize);
    for y in 0..size {
        for x in 0..size {
            let dx = x as f32 + 0.5 - center;
            let dy = y as f32 + 0.5 - center;
            let dist = (dx * dx + dy * dy).sqrt();
            let alpha = if dist <= radius - 0.5 {
                255.0
            } else if dist >= radius + 0.5 {
                0.0
            } else {
                (radius + 0.5 - dist) * 255.0
            };
            rgba.extend_from_slice(&[r, g, b, alpha.round().clamp(0.0, 255.0) as u8]);
        }
    }
    rgba
}

/// Live progress of the local test run(s), rendered on the OS shell so a run can
/// be watched with the window minimised or in the tray: the taskbar/Dock progress
/// bar, the window title (which the Windows taskbar shows on hover) and the tray
/// tooltip. Driven by the dashboard, which aggregates its active runs into one
/// `state` (`normal`/`indeterminate`/`paused`/`interrupted`/`error`/`none`), an optional 0–1
/// `fraction`, a `label` and whether any of them is `failing`, which turns the
/// status dot red. `state = "none"` clears the bar and restores the resting
/// title; run progress leaves the tooltip while the unread count (if any) stays.
/// `waiting` counts the tests of the app's runs that wait at a stop for the
/// person, which the tray's menu offers to show (`refresh_tray_stop`).
#[tauri::command]
fn desktop_set_run_progress(
    app: tauri::AppHandle,
    state: String,
    fraction: Option<f64>,
    label: Option<String>,
    failing: Option<bool>,
    waiting: Option<u32>,
) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        refresh_tray_stop(&handle, waiting.unwrap_or(0));
        let status = progress_bar_status(&state);
        let active = status.is_some();
        let glyph = status_dot_color(&state, fraction, failing.unwrap_or(false));
        if let Some(w) = handle.get_webview_window("main") {
            // A determinate bar carries the fraction as 0–100; an indeterminate
            // one (a countless phase such as install/checkout) carries none.
            let progress = match &status {
                Some(ProgressBarStatus::Indeterminate) | None => None,
                Some(_) => fraction.map(|f| (f.clamp(0.0, 1.0) * 100.0).round() as u64),
            };
            let _ = w.set_progress_bar(ProgressBarState {
                status: Some(status.unwrap_or(ProgressBarStatus::None)),
                progress,
            });
            let title = match label.as_deref().filter(|s| active && !s.is_empty()) {
                Some(l) => format!("▶ {l} · {MAIN_WINDOW_TITLE}"),
                None => MAIN_WINDOW_TITLE.to_string(),
            };
            let _ = w.set_title(&title);
            // Windows only: a small state dot in the corner of the taskbar button
            // (the overlay-icon API is Windows-specific).
            #[cfg(windows)]
            {
                let overlay =
                    glyph.map(|c| tauri::image::Image::new_owned(render_status_dot(c, 16), 16, 16));
                let _ = w.set_overlay_icon(overlay);
            }
        }
        // Tray icon: a state dot while a run is active, the app's own icon when
        // idle — an at-a-glance status when the window is closed to the tray.
        if let Some(tray) = handle.tray_by_id("main") {
            let icon = match glyph {
                Some(c) => Some(tauri::image::Image::new_owned(render_status_dot(c, 32), 32, 32)),
                None => handle.default_window_icon().cloned(),
            };
            let _ = tray.set_icon(icon);
        }
        let mut newly_failed = false;
        if let Some(tray_state) = handle.try_state::<TrayStatus>() {
            let mut inner = tray_state.0.lock().unwrap();
            inner.progress = if active { label.filter(|s| !s.is_empty()) } else { None };
            let failing = failing.unwrap_or(false);
            newly_failed = run_newly_failed(inner.run_failed, &state, failing);
            inner.run_failed = is_failed_end(&state, failing);
        }
        refresh_tray_tooltip(&handle);
        // A run that failed while nobody looked: a Dock bounce on macOS, a
        // flash of the taskbar button on Windows, the urgency hint on Linux.
        if newly_failed {
            if let Some(w) = handle.get_webview_window("main") {
                if !w.is_focused().unwrap_or(false) {
                    let _ = w.request_user_attention(Some(tauri::UserAttentionType::Informational));
                }
            }
        }
    });
}

pub(crate) fn random_hex_32() -> String {
    use rand::RngCore;
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Why a user may not choose `port`, or `None` when they may: from `MIN_PORT`
/// to 65535, and not one of the `BAD_PORTS`.
fn port_refusal(port: u16) -> Option<String> {
    if port < MIN_PORT {
        Some(format!("Choose a port between {MIN_PORT} and 65535."))
    } else if BAD_PORTS.contains(&port) {
        Some(format!("Browsers refuse port {port}: choose another."))
    } else {
        None
    }
}

/// A port a user may choose, read from a settings value.
fn valid_port(value: &serde_json::Value) -> Option<u16> {
    value
        .as_u64()
        .and_then(|port| u16::try_from(port).ok())
        .filter(|port| port_refusal(*port).is_none())
}

/// The port the server listens on from the next start: the settings', or the default.
fn configured_port(app: &AppHandle) -> u16 {
    app.store(STORE_FILE)
        .ok()
        .and_then(|s| s.get(SERVER_PORT_KEY))
        .and_then(|v| valid_port(&v))
        .unwrap_or(DEFAULT_PORT)
}

/// A retention a user may choose, read from a settings value.
fn valid_retention_days(value: &serde_json::Value) -> Option<u32> {
    value
        .as_u64()
        .and_then(|days| u32::try_from(days).ok())
        .filter(|days| *days <= MAX_RETENTION_DAYS)
}

/// The retention the server applies from the next start, when the user chose one.
fn configured_retention_days(app: &AppHandle) -> Option<u32> {
    app.store(STORE_FILE)
        .ok()
        .and_then(|s| s.get(RETENTION_DAYS_KEY))
        .and_then(|v| valid_retention_days(&v))
}

/// `PIWI_RETENTION_DAYS` as the server's sweep reads it (`envInt` in
/// `server/tasks/retention/sweep.ts`): a non-negative number, rounded down.
fn parse_retention_env(value: Option<&str>) -> Option<u32> {
    let days = value?.trim().parse::<f64>().ok()?;
    (days.is_finite() && days >= 0.0).then(|| days.floor().min(f64::from(u32::MAX)) as u32)
}

/// The retention the running server applies: the one this launch gave it, else
/// `PIWI_RETENTION_DAYS` from the environment the app started in, which the
/// server inherits.
struct RetentionAtStart(Option<u32>);

/// The port an installer choices file names, when it names a valid one.
fn read_installer_port(path: &Path) -> Option<u16> {
    let text = std::fs::read_to_string(path).ok()?;
    let choices: serde_json::Value = serde_json::from_str(&text).ok()?;
    valid_port(&choices[SERVER_PORT_KEY])
}

/// Move the port the Windows installer left in `INSTALLER_CHOICES_FILE` into
/// the settings, then delete the file. A file naming no valid port is deleted
/// too; one whose port could not be saved stays for the next start.
fn adopt_installer_choices(app: &AppHandle, app_data_dir: &Path, log_path: &Path) {
    let path = app_data_dir.join(INSTALLER_CHOICES_FILE);
    if !path.exists() {
        return;
    }
    if let Some(port) = read_installer_port(&path) {
        let Ok(store) = app.store(STORE_FILE) else {
            return;
        };
        store.set(SERVER_PORT_KEY, json!(port));
        if store.save().is_err() {
            return;
        }
        append_log(log_path, &format!("server port {port}, chosen in the installer"));
    }
    let _ = std::fs::remove_file(&path);
}

/// Take `preferred` (so the address is bookmarkable and stays the same across
/// launches) and fall back to any free loopback port if it's taken. A small
/// TOCTOU window remains between picking and the server binding; if the port is
/// lost in between the server fails to boot, surfacing as a readiness timeout.
fn pick_port(preferred: u16) -> u16 {
    if std::net::TcpListener::bind(("127.0.0.1", preferred)).is_ok() {
        return preferred;
    }
    std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .expect("failed to acquire a free loopback port")
}

/// The request header carrying the readiness probe's challenge.
const DESKTOP_CHALLENGE_HEADER: &str = "x-piwi-desktop-challenge";

/// The response header the sidecar answers the challenge in.
const DESKTOP_PROOF_HEADER: &str = "x-piwi-desktop-proof";

/// How long one readiness probe waits to connect. Windows retries a connect to a
/// loopback port nobody listens on for seconds before refusing it; this bound
/// keeps each probe made while the server is still starting short.
const PROBE_CONNECT_TIMEOUT: Duration = Duration::from_millis(200);

/// Readiness probe. `/api/health` returns 200 only after the database has
/// migrated, so a 200 means the app is ready to load, when it also answers this
/// probe's fresh challenge with the proof that it holds `token`
/// (`proof_matches`), which only the sidecar this app spawned knows. Another
/// process that took the port first never gets the session bootstrap and the
/// token, and an answer it recorded earlier proves nothing for a new challenge.
fn health_ok(port: u16, token: &str) -> bool {
    use std::io::{Read, Write};
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = std::net::TcpStream::connect_timeout(&addr, PROBE_CONNECT_TIMEOUT) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let challenge = random_hex_32();
    let req = format!(
        "GET /api/health HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\n{DESKTOP_CHALLENGE_HEADER}: {challenge}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    // The headers fit well within this; a read cut short by the timeout keeps what arrived.
    let mut buf = Vec::new();
    let _ = stream.take(16 * 1024).read_to_end(&mut buf);
    health_response_proves(&String::from_utf8_lossy(&buf), token, port, &challenge)
}

/// The most a proof response may hold, head and body together.
const MAX_PROOF_RESPONSE: usize = 16 * 1024;

/// Open a connection to the server on `port` for a request that carries `token`, once the
/// server has proved on that connection that it holds the token (`health_ok`'s challenge). The
/// connection is kept open and returned, so the request with the token goes to the process that
/// proved it, never to one that took the port after the proof. A server that answers the proof
/// and ends the connection gets nothing: the caller opens no other. Every request the shell makes
/// with the token goes through here, the request for the webview's session code
/// (`session::session_url`) included: the webview's own request carries the code, never the token.
pub(crate) fn connect_proving_token(port: u16, token: &str) -> Result<std::net::TcpStream, String> {
    use std::io::{Read, Write};
    const NOT_ANSWERING: &str = "the local server is not answering";
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = std::net::TcpStream::connect_timeout(&addr, PROBE_CONNECT_TIMEOUT)
        .map_err(|_| NOT_ANSWERING.to_string())?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let challenge = random_hex_32();
    let request = format!(
        "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{DESKTOP_CHALLENGE_HEADER}: {challenge}\r\nConnection: keep-alive\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).map_err(|_| NOT_ANSWERING.to_string())?;
    let mut received = Vec::new();
    let mut chunk = [0u8; 2048];
    let (head, exact) = loop {
        if let Some(end) = received.windows(4).position(|w| w == b"\r\n\r\n") {
            let body = &received[end + 4..];
            let head = String::from_utf8_lossy(&received[..end]).to_string();
            match response_body_len(&head, body) {
                Ok(Some(len)) => break (head, len == body.len()),
                Ok(None) => {}
                Err(()) => return Err(NOT_ANSWERING.to_string()),
            }
        }
        if received.len() > MAX_PROOF_RESPONSE {
            return Err(NOT_ANSWERING.to_string());
        }
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => return Err(NOT_ANSWERING.to_string()),
            Ok(n) => received.extend_from_slice(&chunk[..n]),
        }
    };
    if !exact
        || head_has_connection_close(&head)
        || !health_response_proves(&head, token, port, &challenge)
        || !connection_is_open(&stream)
    {
        return Err(NOT_ANSWERING.to_string());
    }
    let _ = stream.set_read_timeout(None);
    Ok(stream)
}

/// How many bytes of `body` the response with `head` has, when `body` holds all of it: `Some`, or
/// `None` when more is to come. A response whose end is not framed (no `Content-Length`, not chunked) is
/// `Err`: it ends only with the connection.
fn response_body_len(head: &str, body: &[u8]) -> Result<Option<usize>, ()> {
    let header = |wanted: &str| {
        head.split("\r\n").skip(1).find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.trim().eq_ignore_ascii_case(wanted).then(|| value.trim().to_string())
        })
    };
    if header("transfer-encoding").is_some_and(|v| v.to_ascii_lowercase().contains("chunked")) {
        return Ok(chunked_body_len(body));
    }
    let len: usize = header("content-length").ok_or(())?.parse().map_err(|_| ())?;
    Ok((body.len() >= len).then_some(len))
}

/// The length of the chunked body at the start of `body` through its last chunk and trailer, or
/// `None` while it is incomplete or unreadable.
fn chunked_body_len(body: &[u8]) -> Option<usize> {
    let mut at = 0;
    loop {
        let line_end = at + body.get(at..)?.windows(2).position(|w| w == b"\r\n")?;
        let size_text = std::str::from_utf8(&body[at..line_end]).ok()?;
        let size = usize::from_str_radix(size_text.split(';').next()?.trim(), 16).ok()?;
        at = line_end + 2;
        if size == 0 {
            // Trailer lines, then the empty line.
            loop {
                let end = at + body.get(at..)?.windows(2).position(|w| w == b"\r\n")?;
                let empty = end == at;
                at = end + 2;
                if empty {
                    return Some(at);
                }
            }
        }
        at = at.checked_add(size)?.checked_add(2)?;
        if body.len() < at {
            return None;
        }
    }
}

/// Whether a response head says the server ends the connection after it.
fn head_has_connection_close(head: &str) -> bool {
    head.split("\r\n").skip(1).any(|line| {
        line.split_once(':').is_some_and(|(name, value)| {
            name.trim().eq_ignore_ascii_case("connection") && value.to_ascii_lowercase().contains("close")
        })
    })
}

/// Whether the peer still holds `stream` open with nothing more to say: a closed or reset
/// connection, or bytes nobody asked for, is not one to send a token on.
fn connection_is_open(stream: &std::net::TcpStream) -> bool {
    if stream.set_nonblocking(true).is_err() {
        return false;
    }
    let open = matches!(
        stream.peek(&mut [0u8; 1]),
        Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock
    );
    stream.set_nonblocking(false).is_ok() && open
}

/// Whether a raw `/api/health` response is a 200 carrying, in
/// [`DESKTOP_PROOF_HEADER`], the proof of `token` for `challenge` on `port`.
fn health_response_proves(response: &str, token: &str, port: u16, challenge: &str) -> bool {
    let head = response.split("\r\n\r\n").next().unwrap_or("");
    let mut lines = head.split("\r\n");
    let ok = lines
        .next()
        .is_some_and(|status| status.split_whitespace().nth(1) == Some("200"));
    ok && !token.is_empty()
        && lines.any(|line| {
            line.split_once(':').is_some_and(|(name, value)| {
                name.trim().eq_ignore_ascii_case(DESKTOP_PROOF_HEADER)
                    && proof_matches(token, port, challenge, value.trim())
            })
        })
}

/// Whether `proof` (hex) is HMAC-SHA256 keyed by `token` over
/// `piwi-desktop-proof:<port>:<challenge>`, compared in constant time (the same
/// proof `@piwitests/core/desktop-proof` makes).
fn proof_matches(token: &str, port: u16, challenge: &str, proof: &str) -> bool {
    use hmac::{Hmac, Mac};
    let Some(proof) = decode_hex(proof) else {
        return false;
    };
    let Ok(mut mac) = Hmac::<sha2::Sha256>::new_from_slice(token.as_bytes()) else {
        return false;
    };
    mac.update(format!("piwi-desktop-proof:{port}:{challenge}").as_bytes());
    mac.verify_slice(&proof).is_ok()
}

/// The proof an honest server makes for `challenge` (the Rust side of `desktopTokenProof`).
#[cfg(test)]
pub(crate) fn proof_of(token: &str, port: u16, challenge: &str) -> String {
    use hmac::Mac;
    let mut mac = hmac::Hmac::<sha2::Sha256>::new_from_slice(token.as_bytes()).unwrap();
    mac.update(format!("piwi-desktop-proof:{port}:{challenge}").as_bytes());
    mac.finalize().into_bytes().iter().map(|b| format!("{b:02x}")).collect()
}

fn decode_hex(text: &str) -> Option<Vec<u8>> {
    let nibbles = text.chars().map(|c| c.to_digit(16)).collect::<Option<Vec<_>>>()?;
    if nibbles.len() % 2 != 0 {
        return None;
    }
    nibbles
        .chunks(2)
        .map(|pair| u8::try_from(pair[0] * 16 + pair[1]).ok())
        .collect()
}

/// The origin the bundled server is served from: the only web origin the
/// dashboard window may show, and the only one granted the app's IPC.
fn sidecar_origin(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

/// Whether `url` is on the sidecar's origin: plain `http` to `127.0.0.1` on its
/// port, with no credentials (`http://127.0.0.1:3000@evil.example` is not).
fn is_sidecar_url(url: &tauri::Url, port: u16) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port_or_known_default() == Some(port)
        && url.username().is_empty()
        && url.password().is_none()
}

/// Where the dashboard window may navigate: the app's own bundled pages (the
/// splash, served from `dev_url` under `tauri dev`), the sidecar's origin once
/// its port is known, and the non-web schemes a page uses (`about:`, `blob:`,
/// `data:`, an IDE's URL scheme). Any other web origin, and a local file, is
/// refused.
fn main_window_may_navigate(
    url: &tauri::Url,
    sidecar_port: Option<u16>,
    dev_url: Option<&tauri::Url>,
) -> bool {
    match url.scheme() {
        "tauri" => true,
        "http" | "https" => {
            url.host_str() == Some("tauri.localhost")
                || dev_url.is_some_and(|dev| dev.origin() == url.origin())
                || sidecar_port.is_some_and(|port| is_sidecar_url(url, port))
        }
        "file" => false,
        _ => true,
    }
}

/// The port of the sidecar the dashboard window may navigate to: none while its session is not live, so history
/// and a page's reload cannot return to the sidecar's origin without a proof.
pub(crate) fn live_sidecar_port(app: &AppHandle) -> Option<u16> {
    let port = app.try_state::<mcp_clients::ServerInfo>().map(|s| s.port);
    app.try_state::<session::Session>().and_then(|session| session.sidecar_port(port))
}

/// A window of the sidecar's origin that was just built stays only if the session is still live on `port`: when the
/// sidecar exited since the live check, `leave_server` has already closed the other windows and this one, built
/// after, would stay on the dead origin, so `close` runs and the open fails.
fn keep_window_if_live(live: Option<u16>, port: u16, close: impl FnOnce()) -> Result<(), String> {
    if live == Some(port) {
        return Ok(());
    }
    close();
    Err("the server is not running".into())
}

/// The IPC grants of the dashboard (`runtime-capabilities/remote.json`), scoped
/// to the exact origin of the sidecar this launch spawned.
fn remote_capability(port: u16) -> String {
    let mut capability: serde_json::Value =
        serde_json::from_str(include_str!("../runtime-capabilities/remote.json"))
            .expect("runtime-capabilities/remote.json is valid JSON");
    capability["remote"] = json!({ "urls": [sidecar_origin(port)] });
    capability.to_string()
}

/// Read the persisted master encryption key, or generate + persist one on first
/// run. Kept stable so secrets stored in the DB (AI keys, SCM tokens) stay
/// readable across launches. Lives in the user-scoped app-data dir.
fn load_or_create_secret(app_data_dir: &PathBuf) -> String {
    let key_path = app_data_dir.join("secret.key");
    if let Ok(existing) = std::fs::read_to_string(&key_path) {
        let trimmed = existing.trim().to_string();
        if !trimmed.is_empty() {
            return trimmed;
        }
    }
    let secret = random_hex_32();
    let _ = private_fs::write_private(&key_path, secret.as_bytes());
    secret
}

/// Read the persisted access token, or generate one on first run. Stable (not
/// per-launch) so the Playwright reporter can be configured once, and prefixed
/// `pd_` so the reporter's existing API-key path sends it as `Authorization:
/// Bearer`. Both the window (via cookie) and the reporter (via bearer) present
/// this same token; only someone who can open this app can read it.
fn load_or_create_token(app_data_dir: &PathBuf) -> String {
    let path = app_data_dir.join("reporter-token");
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let trimmed = existing.trim().to_string();
        if !trimmed.is_empty() {
            return trimmed;
        }
    }
    let token = format!("pd_{}", random_hex_32());
    let _ = private_fs::write_private(&path, token.as_bytes());
    token
}

/// Publish the loopback URL and access token to `~/.piwi/desktop.json` so the
/// Playwright reporter can find this app with no configuration at all — when
/// nothing else sets a server, or, with `desktopApp: 'prefer'`, for every run
/// outside CI. The app's pid lets a reader tell a file left by a crash from a
/// running app.
///
/// Written on every launch because the port is not guaranteed (the settings may
/// name another, and `pick_port` falls back when it is taken) and removed on
/// quit, so the file's presence means "this app is up at this address". Mode
/// 0600: the token is a full-access local credential, and `$HOME` itself is
/// world-readable on most systems.
fn write_discovery_file(
    home: &Path,
    port: u16,
    token: &str,
    links: &HashMap<String, runner::LinkRecord>,
) -> std::io::Result<PathBuf> {
    let dir = home.join(DISCOVERY_DIR);
    private_fs::create_private_dir(&dir)?;
    let path = dir.join(DISCOVERY_FILE);
    private_fs::write_private(&path, discovery_body(port, token, links, None).to_string().as_bytes())?;
    Ok(path)
}

/// The discovery file's content: the address and token, this process's id, and the projects linked
/// to a folder on this machine, so an editor opened on one of those folders
/// connects to its project with no setup, and the bundled server reads a
/// project's git history from its folder; with `hub`, the server as the hub of
/// a run started in a terminal in one of those folders (`discovery_hub_fields`).
/// Readers ignore fields they do not know.
fn discovery_body(
    port: u16,
    token: &str,
    links: &HashMap<String, runner::LinkRecord>,
    hub: Option<&serde_json::Value>,
) -> serde_json::Value {
    let mut projects: Vec<(i64, &str)> = links
        .iter()
        .filter_map(|(id, link)| id.parse::<i64>().ok().map(|id| (id, link.path.as_str())))
        .collect();
    projects.sort();
    // 127.0.0.1 rather than localhost: the server binds v4 loopback only, and
    // localhost resolves to ::1 first on some systems.
    let mut body = json!({
        "url": format!("http://127.0.0.1:{port}"),
        "token": token,
        "pid": std::process::id(),
        "projects": projects.iter().map(|(id, path)| json!({ "id": id, "path": path })).collect::<Vec<_>>(),
    });
    if let (Some(serde_json::Value::Object(fields)), Some(object)) = (hub, body.as_object_mut()) {
        for (key, value) in fields {
            object.insert(key.clone(), value.clone());
        }
    }
    body
}

/// The bundled server as the hub of a run started in a terminal in a linked
/// folder (the reporter's `hub.ts`), from `GET /api/desktop/run-channel`'s
/// answer: its run channel (`runChannel`, `{ path, token }`), where the run's
/// picks go (`send`, `{ url, token }`) and its hub's WebSocket for Piwi Picker
/// (`hub`, `{ url, token }`). `None` without a run channel; a field that does
/// not read as one is left out.
fn discovery_hub_fields(answer: &serde_json::Value) -> Option<serde_json::Value> {
    let channel = answer
        .get("runChannel")?
        .as_str()
        .filter(|value| hub_env::is_run_channel(value))?;
    let (path, token) = channel.rsplit_once('#')?;
    let mut fields = json!({ "runChannel": { "path": path, "token": token } });
    if let Some((url, token)) = answer
        .get("picks")
        .and_then(|value| value.as_str())
        .filter(|value| hub_env::is_picks_address(value))
        .and_then(|value| value.rsplit_once('#'))
    {
        fields["send"] = json!({ "url": url, "token": token });
    }
    let hub = answer.get("hub");
    let url = hub
        .and_then(|hub| hub.get("url"))
        .and_then(|value| value.as_str())
        .filter(|url| url.starts_with("ws://127.0.0.1:") && !url.contains(char::is_whitespace));
    let token = hub
        .and_then(|hub| hub.get("token"))
        .and_then(|value| value.as_str())
        .filter(|token| !token.is_empty());
    if let (Some(url), Some(token)) = (url, token) {
        fields["hub"] = json!({ "url": url, "token": token });
    }
    Some(fields)
}

/// Name the bundled server as the hub in the discovery file, once the window
/// loaded the session of a server that proved its token: read from
/// `GET /api/desktop/run-channel` over a connection that proves it again.
/// Nothing for an app that publishes no discovery file (Piwi Runner).
pub(crate) fn publish_discovery_hub(app: &AppHandle, holds: session::ProofHolds) {
    let (Some(_), Some(info), Some(hub)) = (
        app.try_state::<DiscoveryFile>(),
        app.try_state::<mcp_clients::ServerInfo>(),
        app.try_state::<DiscoveryHub>(),
    ) else {
        return;
    };
    let server = mcp_clients::ServerInfo {
        port: info.port,
        token: info.token.clone(),
    };
    let generation = {
        let mut held = hub.0.lock().unwrap();
        held.generation += 1;
        held.generation
    };
    let app = app.clone();
    std::thread::spawn(move || {
        // `hubSince`, in milliseconds since the epoch: a reader takes no hub named before the machine started.
        // `runsWindow`: the window opens its Runs window for a run `npx piwi runs` hands over (`terminal-runs-`).
        let fields = crate::repro::local_get_json(&server, "/api/desktop/run-channel")
            .ok()
            .and_then(|answer| discovery_hub_fields(&answer))
            .map(|mut fields| {
                fields["hubSince"] = json!(unix_millis());
                fields["runsWindow"] = json!(true);
                fields
            });
        // Stored only while the server that answered still holds its proof and no later publish or withdrawal came.
        let current = app.try_state::<DiscoveryHub>().is_some_and(|hub| {
            let mut held = hub.0.lock().unwrap();
            if held.generation != generation || !holds() {
                return false;
            }
            held.fields = fields;
            true
        });
        if current {
            refresh_discovery_file(&app);
        }
    });
}

/// Now, in milliseconds since the Unix epoch.
fn unix_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_millis() as u64)
}

/// Name no hub in the discovery file: the window left the server, whose run
/// channel goes with it.
pub(crate) fn withdraw_discovery_hub(app: &AppHandle) {
    if let Some(hub) = app.try_state::<DiscoveryHub>() {
        let mut held = hub.0.lock().unwrap();
        held.generation += 1;
        held.fields = None;
    }
    refresh_discovery_file(app);
}

/// Rewrite the discovery file after a folder link changes, while this app
/// publishes one.
pub(crate) fn refresh_discovery_file(app: &AppHandle) {
    let (Some(file), Some(info)) = (
        app.try_state::<DiscoveryFile>(),
        app.try_state::<mcp_clients::ServerInfo>(),
    ) else {
        return;
    };
    // Removed on quit: never bring it back for a server that is going away.
    if !file.0.exists() {
        return;
    }
    // The hub's lock is held until the file is written, so two rewrites never land out of order.
    let hub = app.try_state::<DiscoveryHub>();
    let held = hub.as_ref().map(|hub| hub.0.lock().unwrap());
    let fields = held.as_ref().and_then(|held| held.fields.as_ref());
    let body = discovery_body(info.port, &info.token, &runner::read_links(app), fields);
    let _ = private_fs::write_private(&file.0, body.to_string().as_bytes());
}

/// The bundled Node's name (`externalBin`): `piwi-desktop-node` for the desktop app, `piwi-runner-node` for Piwi Runner
/// (`runner.conf.json`). The Linux packages install it in `/usr/bin` under this name, so each app's has its own.
pub(crate) const NODE_SIDECAR: &str = if cfg!(feature = "runner") { "piwi-runner-node" } else { "piwi-desktop-node" };

/// Convert a path to a string Node can consume as a CLI arg / env value. On
/// Windows, Tauri's resource + app-data paths come back with the `\\?\` verbatim
/// prefix, which Node's module resolver mishandles (it splits `\\?\C:\...` wrong
/// and dies with `EISDIR: lstat 'C:'`) — strip it. No-op on other platforms.
pub(crate) fn node_path(p: &std::path::Path) -> String {
    let s = p.to_string_lossy();
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
}

/// The size at which the server log rotates, and how many rotated files stay
/// beside it (`server.1.log` the newest).
const LOG_MAX_BYTES: u64 = 10 * 1024 * 1024;
const LOG_ROTATED_KEPT: u32 = 2;

/// Serializes the log's writers (the sidecar's supervisor, the webview error
/// bridge, the shell), so lines never interleave and one rotation happens at a time.
static LOG_WRITE: Mutex<()> = Mutex::new(());

/// Append a line to the server log. A release build is a windowed app with no
/// console, so the sidecar's output and any startup errors would otherwise be
/// invisible — this makes them readable in `logs/server.log`, which the tray's
/// Show logs reveals.
fn append_log(path: &std::path::Path, line: &str) {
    use std::io::Write;
    let _guard = LOG_WRITE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    rotate_log_if_full(path, LOG_MAX_BYTES, LOG_ROTATED_KEPT);
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{line}");
    }
}

/// Once `path` holds `max_bytes`, move it to `<stem>.1.<ext>`, each older
/// rotated file one number up, and drop the one past `kept`.
fn rotate_log_if_full(path: &Path, max_bytes: u64, kept: u32) {
    if kept == 0 || !std::fs::metadata(path).is_ok_and(|m| m.len() >= max_bytes) {
        return;
    }
    for n in (1..kept).rev() {
        let _ = std::fs::rename(rotated_log_path(path, n), rotated_log_path(path, n + 1));
    }
    let _ = std::fs::rename(path, rotated_log_path(path, 1));
}

/// The `n`th rotated file of a log: `logs/server.log` → `logs/server.<n>.log`.
fn rotated_log_path(path: &Path, n: u32) -> PathBuf {
    let stem = path.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let name = match path.extension() {
        Some(ext) => format!("{stem}.{n}.{}", ext.to_string_lossy()),
        None => format!("{stem}.{n}"),
    };
    path.with_file_name(name)
}

/// A `PIWI_DEBUG`-style value counts as "on" unless it is empty or an explicit
/// off word — so `PIWI_DEBUG=1`, `=true`, or even a bare `PIWI_DEBUG=` set to
/// `on` all enable it, while `=0`/`false`/`off`/`no` (and unset) do not.
fn is_truthy_flag(value: &str) -> bool {
    !matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "" | "0" | "false" | "off" | "no"
    )
}

/// Whether this launch asked for debug mode: the `--devtools` argument, or a
/// truthy `PIWI_DEBUG` environment value. Split out from `run()` so it is unit
/// testable without a real process environment.
fn debug_mode_requested<'a>(mut args: impl Iterator<Item = &'a str>, piwi_debug: Option<&str>) -> bool {
    args.any(|a| a == "--devtools" || a == "--debug") || piwi_debug.is_some_and(is_truthy_flag)
}

/// Prepare a webview log line for `logs/server.log`: collapse newlines to keep
/// one event on one line, and cap the length so a runaway error loop in the
/// webview cannot grow the log without bound. Truncation lands on a char
/// boundary so a multi-byte character is never split (`String::truncate` would
/// otherwise panic, and this build aborts on panic).
fn clamp_log_line(message: &str) -> String {
    const MAX: usize = 4000;
    let mut msg = message.replace(['\n', '\r'], " ");
    if msg.len() > MAX {
        let mut end = MAX;
        while end > 0 && !msg.is_char_boundary(end) {
            end -= 1;
        }
        msg.truncate(end);
        msg.push('…');
    }
    msg
}

/// Everything needed to (re)spawn the bundled Node server on the *same* loopback
/// port and desktop token, so a restart reconnects the already-loaded window
/// transparently — no re-navigation, and the reporter's discovery file stays valid.
struct ServerConfig {
    server_entry: PathBuf,
    db_path: PathBuf,
    storage_dir: PathBuf,
    secret: String,
    token: String,
    port: u16,
    /// `PIWI_RETENTION_DAYS` for the server, when the user chose a retention.
    retention_days: Option<u32>,
    log_path: PathBuf,
    /// Where Node keeps the compiled code of the server's modules between launches
    /// (`NODE_COMPILE_CACHE`); `None` when the folder could not be created.
    compile_cache_dir: Option<PathBuf>,
}

/// The folder for Node's compile cache of this app version, under `root`, created
/// if needed. Other versions' folders are deleted on another thread, off the
/// startup path: the server's files change with every version, so their cached
/// code never loads again.
fn prepare_compile_cache(root: &Path, version: &str) -> Option<PathBuf> {
    let dir = root.join(version);
    std::fs::create_dir_all(&dir).ok()?;
    let (root, version) = (root.to_path_buf(), version.to_string());
    std::thread::spawn(move || remove_other_versions(&root, &version));
    Some(dir)
}

/// Delete every entry of `root` but the `version` folder.
fn remove_other_versions(root: &Path, version: &str) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        if entry.file_name() != version {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

/// Spawn the bundled Node sidecar running the Nitro server. Returns its event
/// stream and child handle, or `None` when the sidecar is missing or the spawn
/// fails (both logged to the server log; the readiness probe then times out).
fn spawn_server_process(app: &AppHandle, cfg: &ServerConfig) -> Option<(Receiver<CommandEvent>, CommandChild)> {
    let cmd = match app.shell().sidecar(NODE_SIDECAR) {
        Ok(cmd) => cmd,
        Err(e) => {
            append_log(&cfg.log_path, &format!("sidecar '{NODE_SIDECAR}' not found: {e}"));
            return None;
        }
    };
    let mut cmd = cmd
        .args([node_path(&cfg.server_entry)])
        .env("NODE_ENV", "production")
        .env("NITRO_HOST", "127.0.0.1")
        .env("NITRO_PORT", cfg.port.to_string())
        .env("PIWI_DATABASE_PATH", node_path(&cfg.db_path))
        .env("PIWI_STORAGE_PATH", node_path(&cfg.storage_dir))
        .env("PIWI_SECRET_KEY", cfg.secret.clone())
        .env("PIWI_DESKTOP_TOKEN", cfg.token.clone())
        // Tell the bundled Nuxt app it is running in the desktop shell so it hides
        // account/user management (single-user, auth off) and surfaces the local
        // connection details (data location, reporter token, MCP endpoint).
        .env("NUXT_PUBLIC_DESKTOP", "true");
    if let Some(dir) = &cfg.compile_cache_dir {
        cmd = cmd.env("NODE_COMPILE_CACHE", node_path(dir));
    }
    if let Some(days) = cfg.retention_days {
        cmd = cmd.env("PIWI_RETENTION_DAYS", days.to_string());
    }

    match cmd.spawn() {
        Ok(pair) => Some(pair),
        Err(e) => {
            append_log(&cfg.log_path, &format!("failed to spawn server: {e}"));
            None
        }
    }
}

/// What the supervisor does about a sidecar that exited without a deliberate quit.
#[derive(Debug, PartialEq)]
struct CrashDecision {
    /// The crashes counted so far are older than `RESTART_WINDOW_SECS`: count from this one.
    new_window: bool,
    /// The sidecar crashed `MAX_RESTARTS_IN_WINDOW` times inside the window: stop restarting it.
    give_up: bool,
    /// How long to wait before starting it again.
    backoff: Duration,
}

/// The decision after a crash, given the `restarts` already made in the window and how long ago the window began.
fn crash_decision(restarts: u32, window_age: Duration) -> CrashDecision {
    let new_window = window_age > Duration::from_secs(RESTART_WINDOW_SECS);
    let restarts = if new_window { 0 } else { restarts };
    let backoff = RESTART_BACKOFFS_SECS[(restarts as usize).min(RESTART_BACKOFFS_SECS.len() - 1)];
    CrashDecision { new_window, give_up: restarts >= MAX_RESTARTS_IN_WINDOW, backoff: Duration::from_secs(backoff) }
}

/// Own the sidecar for the life of the app: tee its output to the log and, when
/// it exits without a deliberate quit (an OOM crash, say), restart it on the same
/// port and token with a capped backoff so the window is never left pointed at a
/// dead port. A tight crash-loop (`MAX_RESTARTS_IN_WINDOW` inside
/// `RESTART_WINDOW_SECS`) stops the loop rather than hammering. Runs on its own
/// thread and keeps `ServerProcess` pointing at the live child. `respawn` starts
/// the sidecar again; its output goes to `log_path`.
fn supervise_server(
    app: AppHandle,
    log_path: PathBuf,
    respawn: impl Fn(&AppHandle) -> Option<(Receiver<CommandEvent>, CommandChild)> + Send + 'static,
    initial: (Receiver<CommandEvent>, CommandChild),
    shutting_down: Arc<AtomicBool>,
    server: session::ServerSession,
) {
    let (mut rx, child) = initial;
    app.state::<ServerProcess>().0.lock().unwrap().replace(child);

    std::thread::spawn(move || {
        let mut restarts: u32 = 0;
        let mut window_start = Instant::now();

        loop {
            // Drain the sidecar's output (no console in a release build) until it
            // exits or the channel closes.
            while let Some(event) = rx.blocking_recv() {
                match event {
                    CommandEvent::Stdout(line) => append_log(
                        &log_path,
                        &format!("[server] {}", String::from_utf8_lossy(&line).trim_end()),
                    ),
                    CommandEvent::Stderr(line) => append_log(
                        &log_path,
                        &format!("[server:err] {}", String::from_utf8_lossy(&line).trim_end()),
                    ),
                    CommandEvent::Error(err) => append_log(&log_path, &format!("[server:proc] {err}")),
                    CommandEvent::Terminated(payload) => {
                        append_log(
                            &log_path,
                            &format!("[server] exited: code={:?} signal={:?}", payload.code, payload.signal),
                        );
                        break;
                    }
                    _ => {}
                }
            }

            // A deliberate quit killed the server — do not resurrect it.
            if shutting_down.load(Ordering::SeqCst) {
                break;
            }

            // A server that stayed up past the window has recovered; forget older
            // crashes so a much later, isolated crash still gets the full budget.
            let decision = crash_decision(restarts, window_start.elapsed());
            if decision.new_window {
                restarts = 0;
                window_start = Instant::now();
            }
            if decision.give_up {
                append_log(
                    &log_path,
                    "[server] crashed repeatedly — stopping auto-restart; relaunch the app or check the logs.",
                );
                // The give-up is marked before the session ends, so a proof read earlier no longer stands when it does.
                give_up_server(&app);
                session::server_gave_up(&app, &server);
                break;
            }

            let restart = session::server_stopped(&app, &server);
            restarts += 1;
            append_log(
                &log_path,
                &format!("[server] restarting in {}s (attempt {restarts})", decision.backoff.as_secs()),
            );
            let _ = app.emit("server-status", "restarting");
            std::thread::sleep(decision.backoff);

            if shutting_down.load(Ordering::SeqCst) {
                break;
            }

            match respawn(&app) {
                Some((new_rx, new_child)) => {
                    app.state::<ServerProcess>().0.lock().unwrap().replace(new_child);
                    rx = new_rx;
                    session::server_restarted(&app, server.clone(), restart, shutting_down.clone());
                }
                None => {
                    give_up_server(&app);
                    session::server_gave_up(&app, &server);
                    break;
                }
            }
        }
    });
}

/// How often the local runs watcher looks at the local runs.
const RUNS_WATCH_TICK: Duration = Duration::from_secs(1);

/// What the runs watcher does on a tick.
#[derive(Debug, PartialEq)]
enum AwakeChange {
    Take,
    Release,
    Nothing,
}

/// Take the assertion while a local run is going and none is held, once per
/// stretch of runs (`tried`: a refused one is not asked again until the runs
/// end), and release it once no run is.
fn awake_change(running: bool, holding: bool, tried: bool) -> AwakeChange {
    match (running, holding) {
        (true, false) if !tried => AwakeChange::Take,
        (false, true) => AwakeChange::Release,
        _ => AwakeChange::Nothing,
    }
}

/// Watch the local runs, once a second, for the rest of the app's life: list
/// them in the tray, each with its Stop item (`refresh_tray_runs`), enable the
/// Windows taskbar thumbnail's Stop while any runs (`set_stop_enabled`), and keep the
/// machine from sleeping while one is going: a run, a reproduction, a bisect
/// or a Flake Lab session can take an hour, and a sleeping machine stops it. Idle sleep only: the display still turns off, and
/// closing a laptop's lid still puts it to sleep. On Linux it also takes
/// logind's sleep inhibitor, since GNOME suspends an idle machine by asking
/// logind to sleep, which an idle inhibitor does not stop. One thread holds the
/// assertion for the life of the app, since Windows ties
/// `SetThreadExecutionState` to the thread that set it. A refused assertion is
/// logged.
fn watch_local_runs(app: AppHandle, shutting_down: Arc<AtomicBool>, log_path: PathBuf) -> std::io::Result<()> {
    std::thread::Builder::new().name("local-runs".into()).spawn(move || {
        let mut held: Option<keepawake::KeepAwake> = None;
        let mut tried = false;
        let mut listed: Vec<(u32, String)> = Vec::new();
        while !shutting_down.load(Ordering::SeqCst) {
            let runs = app.try_state::<runner::LocalRuns>().map(|runs| runs.listed()).unwrap_or_default();
            if runs != listed {
                listed = runs.clone();
                let handle = app.clone();
                let _ = app.run_on_main_thread(move || {
                    #[cfg(windows)]
                    taskbar_win::set_stop_enabled(!runs.is_empty());
                    refresh_tray_runs(&handle, &runs);
                });
            }
            let running = !listed.is_empty();
            match awake_change(running, held.is_some(), tried) {
                AwakeChange::Take => {
                    tried = true;
                    match keepawake::Builder::default()
                        .idle(true)
                        .sleep(cfg!(target_os = "linux"))
                        .reason("Playwright tests are running")
                        .app_name(APP_NAME)
                        .app_reverse_domain("io.piwitests.dashboard")
                        .create()
                    {
                        Ok(assertion) => held = Some(assertion),
                        Err(e) => append_log(&log_path, &format!("could not keep the machine awake during a run: {e}")),
                    }
                }
                AwakeChange::Release => held = None,
                AwakeChange::Nothing => {}
            }
            if !running {
                tried = false;
            }
            std::thread::sleep(RUNS_WATCH_TICK);
        }
    })?;
    Ok(())
}

/// Id prefix of the tray's Stop items: `stop-run-<run id>`.
const TRAY_STOP_RUN_PREFIX: &str = "stop-run-";

/// The tray's Stop item of each running run: its menu id and its text. A
/// label's `&` is doubled, since the menus read a single one as a mnemonic
/// mark, and control characters become spaces; runs of the same label are
/// numbered from the second on.
fn tray_run_entries(runs: &[(u32, String)]) -> Vec<(String, String)> {
    let mut seen: HashMap<&str, usize> = HashMap::new();
    runs.iter()
        .map(|(id, label)| {
            let count = seen.entry(label.as_str()).or_insert(0);
            *count += 1;
            let text: String = label
                .chars()
                .map(|c| if c.is_control() { ' ' } else { c })
                .collect::<String>()
                .replace('&', "&&");
            let text = if *count > 1 { format!("Stop {text} ({count})") } else { format!("Stop {text}") };
            (format!("{TRAY_STOP_RUN_PREFIX}{id}"), text)
        })
        .collect()
}

/// Event the shell emits to the dashboard window with the shell id of a run
/// the tray's Stop item asks to stop: the window stops it as its own Stop does
/// (`stopRun`), so a run of several steps ends as stopped.
const TRAY_STOP_RUN_EVENT: &str = "piwi:tray-stop";

/// The run a tray Stop item stops, `None` for any other item.
fn tray_stop_run_id(menu_id: &str) -> Option<u32> {
    menu_id.strip_prefix(TRAY_STOP_RUN_PREFIX)?.parse().ok()
}

/// The tray's menu, which the runs watcher adds the Stop items to, and the
/// window's progress Show the stopped test.
struct TrayMenu(tauri::menu::Menu<tauri::Wry>);

/// The items kept in the tray's menu: the runs watcher's under Open, a Stop
/// item per running run, with the id and text it was made with, then a
/// separator while there is any; and, above Open, Show the stopped test while
/// a test waits (`refresh_tray_stop`).
#[derive(Default)]
struct TrayRunItems(Mutex<TrayRunItemsInner>);

#[derive(Default)]
struct TrayRunItemsInner {
    stops: Vec<(String, String, IconMenuItem<tauri::Wry>)>,
    separator: Option<tauri::menu::PredefinedMenuItem<tauri::Wry>>,
    /// Show the stopped test, first in the menu while a test waits, with its text.
    show: Option<(String, IconMenuItem<tauri::Wry>)>,
}

impl TrayRunItemsInner {
    /// Where Open stands in the menu: under Show the stopped test while it shows.
    fn open_at(&self) -> usize {
        usize::from(self.show.is_some())
    }
}

/// Ids of the tray's MCP server… and Desktop app settings…, which open those settings pages.
const TRAY_AGENTS_ID: &str = "agents";
const TRAY_CONNECTION_ID: &str = "connection";

/// Id of the tray's Show the stopped test.
const TRAY_SHOW_STOP_ID: &str = "show-stop";

/// Event the shell emits to the dashboard window as the tray's Show the
/// stopped test is chosen: the window opens its Local runs tray on the first
/// test that waits (`firstWaiting`).
const TRAY_SHOW_STOP_EVENT: &str = "piwi:tray-show-stop";

/// The text of the tray's Show the stopped test for the tests of the app's
/// runs that wait at a stop for the person, which shows the first of them;
/// `None` while none waits.
fn tray_show_stop_text(waiting: u32) -> Option<String> {
    match waiting {
        0 => None,
        1 => Some("Show the stopped test".to_string()),
        count => Some(format!("Show a stopped test ({count} wait)")),
    }
}

/// Keep Show the stopped test first in the tray's menu while a test of the
/// app's runs waits at a stop for the person, its text saying how many wait;
/// none once the window leaves the server (`session::leave_server`). On the
/// main thread.
pub(crate) fn refresh_tray_stop(app: &AppHandle, waiting: u32) {
    let (Some(menu), Some(items)) = (app.try_state::<TrayMenu>(), app.try_state::<TrayRunItems>()) else {
        return;
    };
    let mut items = items.0.lock().unwrap();
    match (tray_show_stop_text(waiting), items.show.take()) {
        (None, Some((text, item))) => {
            // Kept while it stands in the menu, so the Stop items' places still count it.
            if menu.0.remove(&item).is_err() {
                items.show = Some((text, item));
            }
        }
        (None, None) => {}
        (Some(text), Some((shown, item))) => {
            if shown != text {
                let _ = item.set_text(&text);
            }
            items.show = Some((text, item));
        }
        (Some(text), None) => {
            if let Ok(item) = tray_item(app, TRAY_SHOW_STOP_ID, text.as_str(), MenuIcon::ShowStop) {
                if menu.0.insert(&item, 0).is_ok() {
                    items.show = Some((text, item));
                }
            }
        }
    }
}

/// Keep a Stop item per running run in the tray's menu, under Open. The items
/// of the runs still going stay where they are, so a menu open while a run
/// ends or starts moves as little as it can. On the main thread.
fn refresh_tray_runs(app: &AppHandle, runs: &[(u32, String)]) {
    use tauri::menu::PredefinedMenuItem;
    let (Some(menu), Some(items)) = (app.try_state::<TrayMenu>(), app.try_state::<TrayRunItems>()) else {
        return;
    };
    let mut items = items.0.lock().unwrap();
    let first = items.open_at() + 1;
    let wanted = tray_run_entries(runs);
    items.stops.retain(|(id, text, item)| {
        let keep = wanted.iter().any(|(w_id, w_text)| w_id == id && w_text == text);
        if !keep {
            let _ = menu.0.remove(item);
        }
        keep
    });
    for (index, (id, text)) in wanted.iter().enumerate() {
        let present = items.stops.get(index).is_some_and(|(have, _, _)| have == id);
        if present {
            continue;
        }
        if let Ok(item) = tray_item(app, id.as_str(), text.as_str(), MenuIcon::StopRun) {
            let _ = menu.0.insert(&item, first + index);
            items.stops.insert(index, (id.clone(), text.clone(), item));
        }
    }
    match (&items.separator, items.stops.is_empty()) {
        (Some(separator), true) => {
            let _ = menu.0.remove(separator);
            items.separator = None;
        }
        (None, false) => {
            if let Ok(separator) = PredefinedMenuItem::separator(app) {
                let _ = menu.0.insert(&separator, first + items.stops.len());
                items.separator = Some(separator);
            }
        }
        _ => {}
    }
}

/// The server is down for good: end the readiness wait, which says so on the
/// splash, and tell the dashboard (`server-status`).
fn give_up_server(app: &AppHandle) {
    app.state::<ServerGaveUp>().0.store(true, Ordering::SeqCst);
    let _ = app.emit("server-status", "crashed");
}

/// The script writing `text` in the splash page's status line: a no-op on any
/// other page, such as the dashboard once the window loaded it.
pub(crate) fn splash_status_script(text: &str) -> String {
    format!(
        "var s=document.getElementById('splash-status');if(s){{s.textContent={};}}",
        serde_json::to_string(text).unwrap_or_else(|_| "''".into())
    )
}

/// Write `text` in the splash's status line. With `reveal`, bring the window up too: a launch to the tray leaves
/// it hidden, and a server that does not start is news the person has to see. Without it the window stays as it was, so
/// a restart after a crash does not open a window the person closed to the tray.
fn show_splash_status(app: &AppHandle, text: &'static str, reveal: bool) {
    if let Some(session) = app.try_state::<session::Session>() {
        session.set_status(Some(text));
    }
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(w) = handle.get_webview_window("main") {
            let _ = w.eval(&splash_status_script(text));
            if reveal {
                let _ = w.show();
            }
        }
    });
}

/// Write the splash's status line again once the splash loads: a status set while the window was still
/// leaving the server's page would be lost.
pub(crate) fn reapply_splash_status(webview: &tauri::Webview) {
    if let Some(text) = webview.try_state::<session::Session>().and_then(|s| s.status()) {
        let _ = webview.eval(&splash_status_script(text));
    }
}

/// Everything leaving the app must undo: remember the window state, stop the
/// bundled server and the local test runs, and withdraw the reporter discovery
/// file. Runs on every quit (`RunEvent::ExitRequested`) and from the updater's
/// pre-exit hook, since the Windows updater leaves through
/// `std::process::exit` without that event (see updates.rs). Idempotent.
///
/// With `server_wait`, blocks until the server process is really gone (at most
/// that long): a kill only starts the termination, and until it completes the
/// files the server has loaded — the bundled native modules — stay locked.
pub(crate) fn shut_down(app_handle: &AppHandle, server_wait: Option<Duration>) {
    // Save where the windows are: the plugin saves on `RunEvent::Exit`, which
    // the Windows updater's exit never sends.
    save_window_places(app_handle);
    // Tell the supervisor this stop is deliberate so it doesn't restart
    // the server we are about to kill.
    if let Some(flag) = app_handle.try_state::<ShuttingDown>() {
        flag.0.store(true, Ordering::SeqCst);
    }
    // Local test runs die with the shell — never orphan a browser fleet. They stop first, while the server is up to
    // take the end each run's reporter sends in the grace `kill_all` gives it.
    run_target::quit_requested_runs(app_handle);
    if let Some(runs) = app_handle.try_state::<runner::LocalRuns>() {
        runs.kill_all();
    }
    // The requested runs it held end too, while the server is up to tell their instance.
    run_target::end_requested_runs_on_quit(app_handle);
    // Best-effort: stop the bundled server so no orphan process lingers.
    if let Some(child) = app_handle.state::<ServerProcess>().0.lock().unwrap().take() {
        kill_server(child, server_wait);
    }
    // Withdraw the reporter discovery file with the server it points
    // at, so a later test run does not try a dead port.
    if let Some(discovery) = app_handle.try_state::<DiscoveryFile>() {
        let _ = std::fs::remove_file(&discovery.0);
    }
}

/// Save where the windows are, on the main thread: the plugin holds its cache
/// while it reads each window's place, a read another thread makes by waiting
/// on the main thread, where the plugin's own window handlers take the same
/// cache. From another thread (the updater's exit) the save is sent to the main
/// thread, and waited for a moment.
fn save_window_places(app: &AppHandle) {
    if std::thread::current().name() == Some("main") {
        save_windows(app);
        return;
    }
    let (saved, wait) = std::sync::mpsc::channel();
    let handle = app.clone();
    let sent = app.run_on_main_thread(move || {
        save_windows(&handle);
        let _ = saved.send(());
    });
    if sent.is_ok() {
        let _ = wait.recv_timeout(Duration::from_secs(2));
    }
}

/// The main window's state in the text of the window-state plugin's file, or null with none in it.
fn main_window_state(saved: &str) -> serde_json::Value {
    let windows: serde_json::Value = serde_json::from_str(saved).unwrap_or_default();
    windows.get("main").cloned().unwrap_or_default()
}

/// The main window's state as the window-state plugin last saved it, or null with nothing saved of it yet.
fn saved_main_window_state(app: &AppHandle) -> serde_json::Value {
    window_state_file(app)
        .and_then(|file| std::fs::read_to_string(file).ok())
        .map_or(serde_json::Value::Null, |saved| main_window_state(&saved))
}

fn window_state_file(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_config_dir().ok()?;
    Some(dir.join(tauri_plugin_window_state::DEFAULT_FILENAME))
}

/// What was saved of the main window before a launch to the tray, null for nothing, until the window first shows
/// (`await_first_show`, Linux only). Until then Tauri reads a default size and place of the window.
static UNSHOWN_MAIN_WINDOW: Mutex<Option<serde_json::Value>> = Mutex::new(None);

/// Save every window's state, a main window yet to show keeping the one it had.
fn save_windows(app: &AppHandle) {
    let _ = app.save_window_state(WINDOW_STATE_FLAGS);
    let Some(kept) = UNSHOWN_MAIN_WINDOW.lock().unwrap().clone() else {
        return;
    };
    if let Some(file) = window_state_file(app) {
        if let Some(text) = std::fs::read_to_string(&file).ok().and_then(|saved| with_main_window_state(&saved, kept)) {
            let _ = std::fs::write(file, text);
        }
    }
}

/// The text of the window-state plugin's file with `main` as the main window's state, or with none when it is null.
fn with_main_window_state(saved: &str, main: serde_json::Value) -> Option<String> {
    let mut windows: serde_json::Map<String, serde_json::Value> = serde_json::from_str(saved).ok()?;
    if main.is_null() {
        windows.remove("main");
    } else {
        windows.insert("main".into(), main);
    }
    serde_json::to_string_pretty(&windows).ok()
}

/// Kill the server sidecar, waiting up to `wait` for it to exit. Only the
/// Windows updater asks to wait — its installer overwrites the files next — so
/// the wait is Windows-only.
fn kill_server(child: CommandChild, wait: Option<Duration>) {
    #[cfg(windows)]
    {
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};

        // Opened before the kill, while the live child still pins its pid, so
        // the handle cannot belong to a later process reusing the number.
        let process = wait.and_then(|_| unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, child.pid()) }.ok());
        let _ = child.kill();
        if let (Some(process), Some(wait)) = (process, wait) {
            let millis = u32::try_from(wait.as_millis()).unwrap_or(u32::MAX);
            unsafe {
                WaitForSingleObject(process, millis);
                let _ = CloseHandle(process);
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = wait;
        let _ = child.kill();
    }
}

// ── Desktop service settings, exposed to the in-app Settings UI over IPC ───────
// The bundled dashboard webview drives the same "run in background" and "start on
// login" options as the tray, and the server's port. window.__TAURI__ is injected
// into the desktop webview (withGlobalTauri) and reachable only there — a plain
// browser at the same loopback URL has no native IPC bridge — and the `remote`
// capability grants the loopback origin access. The webview feature-detects the
// bridge and falls back to pointing at the tray when it is absent.

#[derive(serde::Serialize)]
struct ServiceSettings {
    run_in_background: bool,
    start_on_login: bool,
    /// The port the server listens on from the next start.
    server_port: u16,
    /// The port it listens on now: another one when `server_port` was taken at
    /// startup or changed since.
    active_port: u16,
    /// The days of runs the server keeps from the next start; `None` until the
    /// user chose (the server then follows the environment).
    retention_days: Option<u32>,
    /// The retention the running server applies (see `RetentionAtStart`).
    active_retention_days: Option<u32>,
}

#[tauri::command]
fn desktop_get_service_settings(app: tauri::AppHandle) -> ServiceSettings {
    let run_in_background = app.try_state::<RunInBackground>().is_some_and(|s| s.is_on());
    let start_on_login = app.autolaunch().is_enabled().unwrap_or(false);
    ServiceSettings {
        run_in_background,
        start_on_login,
        server_port: configured_port(&app),
        active_port: app.state::<mcp_clients::ServerInfo>().port,
        retention_days: configured_retention_days(&app),
        active_retention_days: app.try_state::<RetentionAtStart>().and_then(|r| r.0),
    }
}

/// Set the days of runs the server's nightly sweep keeps, from the next start
/// (0 keeps them all).
#[tauri::command]
fn desktop_set_retention_days(app: tauri::AppHandle, days: u32) -> Result<(), String> {
    if days > MAX_RETENTION_DAYS {
        return Err(format!("Choose at most {MAX_RETENTION_DAYS} days."));
    }
    let store = app.store(STORE_FILE).map_err(|e| e.to_string())?;
    store.set(RETENTION_DAYS_KEY, json!(days));
    store.save().map_err(|e| e.to_string())
}

/// Set the port the server listens on from the next start.
#[tauri::command]
fn desktop_set_server_port(app: tauri::AppHandle, port: u16) -> Result<(), String> {
    if let Some(refusal) = port_refusal(port) {
        return Err(refusal);
    }
    let store = app.store(STORE_FILE).map_err(|e| e.to_string())?;
    store.set(SERVER_PORT_KEY, json!(port));
    store.save().map_err(|e| e.to_string())
}

#[tauri::command]
fn desktop_set_run_in_background(app: tauri::AppHandle, enabled: bool) {
    set_run_in_background(&app, enabled);
}

#[tauri::command]
fn desktop_set_start_on_login(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    set_start_on_login(&app, enabled)
}

// ── Webview-shell affordances the loopback dashboard drives over IPC ────────────
// A webview has no browser chrome, so external links, native notifications, and
// file downloads have to go through the shell. The bundled dashboard calls these
// (only in the desktop build) instead of relying on `target="_blank"`, the Web
// Notification API, or `download` links, none of which work inside the webview.

/// Open a web/mail link in the user's default browser. Scheme-restricted so a
/// stray call can't reveal a file path or launch an app URL.
#[tauri::command]
fn desktop_open_external(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let allowed = url.starts_with("http://") || url.starts_with("https://") || url.starts_with("mailto:");
    if !allowed {
        return Err("unsupported url scheme".into());
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}

/// Argv (after the launcher command) that opens `path` at an optional
/// line/column through an IDE's command-line launcher.
///
///  - VS Code family: `--goto <path>:<line>:<col>` — the flag makes the trailing
///    `:line:col` a caret position rather than part of the file name.
///  - JetBrains: `--line <n> --column <c> <path>` — the flags precede the path.
///
/// Line and column are included only when present.
fn ide_launcher_args(
    family: &str,
    path: &str,
    line: Option<u32>,
    column: Option<u32>,
) -> Result<Vec<String>, String> {
    match family {
        "vscode" => {
            let mut target = path.to_string();
            if let Some(l) = line {
                target.push_str(&format!(":{l}"));
                if let Some(c) = column {
                    target.push_str(&format!(":{c}"));
                }
            }
            Ok(vec!["--goto".to_string(), target])
        }
        "jetbrains" => {
            let mut args: Vec<String> = Vec::new();
            if let Some(l) = line {
                args.push("--line".to_string());
                args.push(l.to_string());
                if let Some(c) = column {
                    args.push("--column".to_string());
                    args.push(c.to_string());
                }
            }
            args.push(path.to_string());
            Ok(args)
        }
        other => Err(format!("unknown IDE family: {other}")),
    }
}

/// The launchers the VS Code flavors put on the PATH.
const VSCODE_LAUNCHERS: &[&str] = &["code", "code-insiders", "codium", "cursor"];

/// The JetBrains IDEs' launchers: the names Toolbox gives its shell scripts and
/// an install's `bin` folder uses.
const JETBRAINS_LAUNCHERS: &[&str] = &[
    "idea",
    "webstorm",
    "pycharm",
    "phpstorm",
    "goland",
    "rubymine",
    "clion",
    "rider",
    "rustrover",
    "datagrip",
    "dataspell",
    "aqua",
    "fleet",
    "studio",
    "writerside",
];

/// Whether the webview may have `command` spawned for `family`: only a known
/// IDE launcher of that family, looked up on the PATH and in the IDEs' install
/// folders. Any other name, a path or an interpreter (`sh`, `python3`) never is.
fn is_known_launcher(family: &str, command: &str) -> bool {
    match family {
        "vscode" => VSCODE_LAUNCHERS.contains(&command),
        "jetbrains" => JETBRAINS_LAUNCHERS.contains(&command),
        _ => false,
    }
}

/// Open a source file in a local IDE by spawning its command-line launcher
/// (`code --goto …`, `rider --line …`). The desktop shell does this natively, so
/// it needs no `vscode://`/`jetbrains://` protocol handler, JetBrains Toolbox,
/// open-project name to match or "allow unsigned requests", which the URL
/// schemes depend on.
///
/// Resolves `true` when the launcher started, `false` when the command is not
/// a known IDE launcher or no IDE installed it where the shell looks (so the
/// webview can fall back to a URL scheme), and errors on a non-absolute path or
/// a file that does not exist. The command must be one of the known launchers
/// (`is_known_launcher`), found on the PATH or in the folders the IDEs install
/// their launchers to (`ide_launcher`); the path must be an existing file.
#[tauri::command]
fn desktop_open_in_ide(
    app: tauri::AppHandle,
    command: String,
    family: String,
    path: String,
    line: Option<u32>,
    column: Option<u32>,
) -> Result<bool, String> {
    if !is_known_launcher(&family, &command) {
        return Ok(false);
    }
    let file = std::path::Path::new(&path);
    if !file.is_absolute() {
        return Err("the file path must be absolute".into());
    }
    if !file.is_file() {
        return Err(format!("file not found: {path}"));
    }
    let args = ide_launcher_args(&family, &path, line, column)?;

    // A missing launcher is reported as `false`, not raised, so the caller can
    // still try a URL scheme. On a successful spawn the child is held on a
    // background task until it exits: the launcher hands the file off to the
    // running IDE and returns in well under a second, but dropping the handle
    // immediately could cut that handoff short.
    let roots = ide_launcher::SearchRoots::from_env(app.path().home_dir().ok());
    let Some(launcher) =
        ide_launcher::resolve_launcher(&roots, ide_launcher::Os::current(), &family, &command)
    else {
        return Ok(false);
    };
    match app.shell().command(launcher).args(args).spawn() {
        Ok((mut rx, child)) => {
            tauri::async_runtime::spawn(async move {
                let _child = child;
                while rx.recv().await.is_some() {}
            });
            Ok(true)
        }
        Err(_) => Ok(false),
    }
}

/// Restore, show and focus `window`. Focusing alone does nothing on a minimized
/// or hidden window. On Windows, `set_focus` gets past the focus-stealing
/// prevention that refuses a background app the foreground (tao simulates a key
/// press when `SetForegroundWindow` is refused).
fn bring_to_front(window: &tauri::WebviewWindow) {
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

/// Have Tauri create the main window hidden, for a launch to the tray. Such a window is never shown first and hidden
/// after: GNOME on X11 does not show again a window hidden before its title bar was attached.
pub(crate) fn create_main_window_hidden(config: &mut tauri::Config) {
    for window in config.app.windows.iter_mut().filter(|w| w.label == "main") {
        window.visible = false;
    }
}

/// Follow the main window, created hidden, until it first shows, maximized when it was last left so or with `maximize`:
/// GNOME on X11 drops a maximize asked before that. The state saved of the window stays as it is until then
/// (`save_windows`).
#[cfg(target_os = "linux")]
pub(crate) fn await_first_show(app: &AppHandle, maximize: bool) {
    use gtk::prelude::{ContainerExt as _, GtkWindowExt as _, ObjectExt as _, WidgetExt as _, WidgetExtManual as _};

    let Some(window) = app.get_webview_window("main").and_then(|w| w.gtk_window().ok()) else {
        return;
    };
    let saved = saved_main_window_state(app);
    let maximize = maximize || saved["maximized"] == true;
    *UNSHOWN_MAIN_WINDOW.lock().unwrap() = Some(saved);

    // GTK sizes the web view as the window shows: until then, give it the window's size, or the page finds itself 0
    // pixels wide. Once idle, when the size the window-state plugin restores has reached the window.
    let hidden = window.clone();
    gtk::glib::idle_add_local_once(move || {
        if hidden.is_visible() {
            return;
        }
        for child in hidden.children() {
            child.show_all();
        }
        let (width, height) = hidden.size();
        hidden.size_allocate(&gtk::Allocation::new(0, 0, width, height));
    });

    let handler = std::rc::Rc::new(std::cell::Cell::new(None));
    let first = handler.clone();
    handler.set(Some(window.connect_map_event(move |window, _| {
        if let Some(handler) = first.take() {
            window.disconnect(handler);
            *UNSHOWN_MAIN_WINDOW.lock().unwrap() = None;
            if maximize {
                window.maximize();
            }
        }
        gtk::glib::Propagation::Proceed
    })));
}

/// Bring the dashboard window to the front. The dashboard calls it once it has
/// navigated to a page the user opened in the system browser (a dashboard link
/// clicked in a terminal), so the page shows up where they are looking.
#[tauri::command]
fn desktop_bring_to_front(app: tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        bring_to_front(&w);
    }
}

/// Whether the windows opened at run time take the zoom shortcuts: on Windows,
/// where the web view zooms itself. On macOS and Linux Tauri's shortcut script
/// calls an IPC command, and these windows hold no IPC grant.
const RUNTIME_WINDOW_ZOOM: bool = cfg!(windows);

/// Unique label for each runtime-created auxiliary window (Tauri requires labels
/// to be distinct for the life of the app).
static AUX_WINDOW_SEQ: AtomicU32 = AtomicU32::new(0);

/// Open a dashboard URL in a new app window. `target="_blank"` and `window.open`
/// are dropped inside the webview, so a link that should open a standalone
/// window — the Playwright trace viewer, a captured attachment — does nothing
/// there without this. Restricted to the bundled server's exact origin
/// (`is_sidecar_url`) so a stray call can't point a window at an external site
/// or another local server; because the new window
/// belongs to this app it shares the webview's cookie jar, so the desktop
/// access-token cookie rides along and the guarded file routes it loads
/// (`/api/files/...`, and the trace the viewer fetches) are authorized.
#[tauri::command]
async fn desktop_open_window(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let parsed = tauri::Url::parse(&url).map_err(|e| e.to_string())?;
    let port = live_sidecar_port(&app).ok_or("the server is not running")?;
    if !is_sidecar_url(&parsed, port) {
        return Err("unsupported url".into());
    }
    let label = format!("aux-{}", AUX_WINDOW_SEQ.fetch_add(1, Ordering::Relaxed));
    let window = tauri::WebviewWindowBuilder::new(&app, label, tauri::WebviewUrl::External(parsed))
        .title(APP_NAME)
        .inner_size(1200.0, 820.0)
        .zoom_hotkeys_enabled(RUNTIME_WINDOW_ZOOM)
        .build()
        .map_err(|e| e.to_string())?;
    keep_window_if_live(live_sidecar_port(&app), port, || {
        let _ = window.close();
    })?;
    // In debug mode, open the inspector on the new window too (the trace viewer,
    // an attachment) so it can be debugged like the main window.
    if app.try_state::<DebugMode>().is_some_and(|d| d.0) {
        window.open_devtools();
    }
    Ok(())
}

/// Label prefix of the run output windows ([`desktop_open_output_window`]):
/// `output-<name>_<n>`.
const OUTPUT_WINDOW_PREFIX: &str = "output-";

/// Event the shell emits with a run output window's label once it is gone.
const OUTPUT_WINDOW_CLOSED_EVENT: &str = "piwi:output-window-closed";

/// Whether `name` may name a run output window: 1 to 64 lowercase letters,
/// digits and dashes.
fn is_output_window_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// The name of the run output window labeled `label`; None for any other window.
fn output_window_name(label: &str) -> Option<&str> {
    let (name, n) = label.strip_prefix(OUTPUT_WINDOW_PREFIX)?.rsplit_once('_')?;
    let numbered = !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit());
    (numbered && is_output_window_name(name)).then_some(name)
}

/// Close the run output windows opened under `name`, or all of them.
fn close_output_windows(app: &AppHandle, name: Option<&str>) {
    for (label, window) in app.webview_windows() {
        if output_window_name(&label).is_some_and(|found| name.map_or(true, |n| n == found)) {
            let _ = window.close();
        }
    }
}

/// Open a run's output in a window of its own, named `name`, and return its
/// label. The window shows the dashboard's `/desktop/run-output` page, which
/// the dashboard window feeds over a `BroadcastChannel` of their origin: it
/// holds no IPC grant (the capabilities name the main window only) and stays on
/// the sidecar's origin. A window still open under `name` closes first.
#[tauri::command]
async fn desktop_open_output_window(app: tauri::AppHandle, name: String) -> Result<String, String> {
    if !is_output_window_name(&name) {
        return Err("invalid output window name".into());
    }
    let port = live_sidecar_port(&app).ok_or("the server is not running")?;
    let url = tauri::Url::parse(&format!(
        "{}/desktop/run-output?name={name}",
        sidecar_origin(port)
    ))
    .map_err(|e| e.to_string())?;
    close_output_windows(&app, Some(&name));
    let label = format!(
        "{OUTPUT_WINDOW_PREFIX}{name}_{}",
        AUX_WINDOW_SEQ.fetch_add(1, Ordering::Relaxed)
    );
    let window = tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::External(url))
        .title(APP_NAME)
        .inner_size(960.0, 640.0)
        .zoom_hotkeys_enabled(RUNTIME_WINDOW_ZOOM)
        .on_document_title_changed(|window, title| {
            let _ = window.set_title(&title);
        })
        .on_navigation(move |url| is_sidecar_url(url, port))
        .build()
        .map_err(|e| e.to_string())?;
    keep_window_if_live(live_sidecar_port(&app), port, || {
        let _ = window.close();
    })?;
    Ok(label)
}

/// Label prefix of a page window ([`desktop_open_page_window`]):
/// `page-<run>-<lane>` for the page a lane's test shows, `page-<run>-<lane>-<page>`
/// for one of its pages.
const PAGE_WINDOW_PREFIX: &str = "page-";

/// Whether `value` is a run's name on the hub (`PIWI_RUN_REF`): 1 to 64
/// letters, digits, `_` and `-`, which a window label takes as it is.
fn is_run_ref(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Whether `value` names a page of a lane's worker (`isLanePageId` in
/// `@piwitests/core/run-channel`): `p` and a number from 1, of at most nine
/// digits.
fn is_lane_page_id(value: &str) -> bool {
    let digits = value.strip_prefix('p').unwrap_or("");
    (1..=9).contains(&digits.len()) && !digits.starts_with('0') && digits.bytes().all(|b| b.is_ascii_digit())
}

/// The smallest and the largest inner size of a page window, in logical
/// pixels: the page's viewport and the window's bar over it are asked within.
const PAGE_WINDOW_MIN: (u32, u32) = (320, 240);
const PAGE_WINDOW_MAX: (u32, u32) = (3840, 2400);

/// The size a page window is asked to take, within its bounds.
fn page_window_size(width: u32, height: u32) -> tauri::LogicalSize<f64> {
    tauri::LogicalSize::new(
        f64::from(width.clamp(PAGE_WINDOW_MIN.0, PAGE_WINDOW_MAX.0)),
        f64::from(height.clamp(PAGE_WINDOW_MIN.1, PAGE_WINDOW_MAX.1)),
    )
}

/// Open a page of a running test in a window of its own at the size asked (its
/// viewport and the window's bar, in logical pixels, which the person can
/// resize), and return its label: the dashboard's `/desktop/run-page` page for
/// the run named `run_ref`, its lane `lane` (Playwright's `parallelIndex`,
/// which the worker that replaces a failed one keeps) and `page`, one of the
/// lane's pages, or none for the page its test shows. The page reads the runs'
/// hub itself, behind the desktop guard as the dashboard window does: the
/// window holds no IPC grant (the capabilities name the main window only) and
/// stays on the sidecar's origin. A window already open on that page comes
/// forward at the size asked instead. The window takes where the last page
/// window was, and the size asked.
#[tauri::command]
async fn desktop_open_page_window(
    app: tauri::AppHandle,
    run_ref: String,
    lane: u32,
    page: Option<String>,
    width: u32,
    height: u32,
) -> Result<String, String> {
    if !is_run_ref(&run_ref) {
        return Err("invalid run".into());
    }
    if page.as_deref().is_some_and(|page| !is_lane_page_id(page)) {
        return Err("invalid page".into());
    }
    let size = page_window_size(width, height);
    let label = match &page {
        Some(page) => format!("{PAGE_WINDOW_PREFIX}{run_ref}-{lane}-{page}"),
        None => format!("{PAGE_WINDOW_PREFIX}{run_ref}-{lane}"),
    };
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.set_size(size);
        bring_to_front(&window);
        return Ok(label);
    }
    let port = live_sidecar_port(&app).ok_or("the server is not running")?;
    let query = match &page {
        Some(page) => format!("ref={run_ref}&lane={lane}&page={page}"),
        None => format!("ref={run_ref}&lane={lane}"),
    };
    let url = tauri::Url::parse(&format!("{}/desktop/run-page?{query}", sidecar_origin(port)))
        .map_err(|e| e.to_string())?;
    let window = tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::External(url))
        .title(APP_NAME)
        .inner_size(size.width, size.height)
        .min_inner_size(f64::from(PAGE_WINDOW_MIN.0), f64::from(PAGE_WINDOW_MIN.1))
        .zoom_hotkeys_enabled(RUNTIME_WINDOW_ZOOM)
        .on_document_title_changed(|window, title| {
            let _ = window.set_title(&title);
        })
        .on_navigation(move |url| is_sidecar_url(url, port))
        .build()
        .map_err(|e| e.to_string())?;
    // The window-state plugin gave it the last page window's place and size: the page's size wins.
    let _ = window.set_size(size);
    keep_window_if_live(live_sidecar_port(&app), port, || {
        let _ = window.close();
    })?;
    Ok(label)
}

/// Label of the Runs window ([`desktop_open_runs_window`]): one window.
const RUNS_WINDOW_LABEL: &str = "runs";

/// Open the Runs window, or bring it forward when it is open, and return its
/// label: the dashboard's `/desktop/runs` page, every worker of a run the
/// shell starts live, each a tile, with the run's timeline. The page reads the
/// runs' hub itself, behind the desktop guard as the dashboard window does: the
/// window holds no IPC grant (the capabilities name the main window only) and
/// stays on the sidecar's origin.
#[tauri::command]
async fn desktop_open_runs_window(app: tauri::AppHandle) -> Result<String, String> {
    if let Some(window) = app.get_webview_window(RUNS_WINDOW_LABEL) {
        bring_to_front(&window);
        return Ok(RUNS_WINDOW_LABEL.into());
    }
    let port = live_sidecar_port(&app).ok_or("the server is not running")?;
    let url = tauri::Url::parse(&format!("{}/desktop/runs", sidecar_origin(port))).map_err(|e| e.to_string())?;
    let window = tauri::WebviewWindowBuilder::new(&app, RUNS_WINDOW_LABEL, tauri::WebviewUrl::External(url))
        .title(APP_NAME)
        .inner_size(1280.0, 860.0)
        .min_inner_size(480.0, 360.0)
        .zoom_hotkeys_enabled(RUNTIME_WINDOW_ZOOM)
        .on_document_title_changed(|window, title| {
            let _ = window.set_title(&title);
        })
        .on_navigation(move |url| is_sidecar_url(url, port))
        .build()
        .map_err(|e| e.to_string())?;
    keep_window_if_live(live_sidecar_port(&app), port, || {
        let _ = window.close();
    })?;
    Ok(RUNS_WINDOW_LABEL.into())
}

/// Close the run output windows opened under `name`
/// ([`desktop_open_output_window`]).
#[tauri::command]
fn desktop_close_output_window(app: tauri::AppHandle, name: String) -> Result<(), String> {
    if !is_output_window_name(&name) {
        return Err("invalid output window name".into());
    }
    close_output_windows(&app, Some(&name));
    Ok(())
}

/// Close every run output window whose name `keep` does not hold: the
/// dashboard window's page, once it took back its runs after a reload, keeps
/// the windows its runs show their output in, and no other.
#[tauri::command]
fn desktop_close_other_output_windows(app: tauri::AppHandle, keep: Vec<String>) {
    for (label, window) in app.webview_windows() {
        if output_window_name(&label).is_some_and(|name| !keep.iter().any(|kept| kept == name)) {
            let _ = window.close();
        }
    }
}

/// Event the shell emits to the dashboard window with the `id` of a
/// notification the user clicked (see `desktop_notify`).
const NOTIFICATION_CLICK_EVENT: &str = "piwi:notification-click";

/// The key of a notification's `extra` data that holds the dashboard page a
/// click on it opens (`show_notification`).
const NOTIFICATION_PAGE_KEY: &str = "piwiPage";

/// Whether the dashboard window is where the user looks: shown, not minimized,
/// and focused. The page tells about what happens while it is; a notification
/// then shows without counting as unread.
fn main_window_in_front(app: &AppHandle) -> bool {
    app.get_webview_window("main").is_some_and(|w| {
        w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false) && w.is_focused().unwrap_or(false)
    })
}

/// Show a native OS notification. A click on it (`report_notification_clicks`)
/// opens `page`, or hands `id` back to the page that showed it. While the
/// dashboard window is not in front, it counts as unread.
fn show_notification(app: &AppHandle, title: &str, body: &str, id: Option<i32>, page: Option<&str>) -> Result<(), String> {
    let mut builder = app.notification().builder().title(title).body(body);
    if let Some(id) = id {
        builder = builder.id(id);
    }
    if let Some(page) = page {
        builder = builder.extra(NOTIFICATION_PAGE_KEY, page);
    }
    builder.show().map_err(|e| e.to_string())?;
    if !main_window_in_front(app) {
        let status = body.lines().next().filter(|line| !line.is_empty()).unwrap_or(title);
        note_unread(app, status.to_string());
    }
    Ok(())
}

/// Show a native OS notification for the page (the webview's own Notification
/// API is unavailable / permission-denied there). `id` is what a click on it
/// reports back to the page (`NOTIFICATION_CLICK_EVENT`).
#[tauri::command]
fn desktop_notify(app: tauri::AppHandle, title: String, body: String, id: Option<i32>) -> Result<(), String> {
    show_notification(&app, &title, &body, id, None)
}

/// A click on a notification (`tap`) opens the page it is about, or brings the
/// dashboard window forward and hands the notification's id to the page that
/// showed it. Registered before the first notification: the plugin reports clicks only
/// on notifications shown once a handler exists. Windows and Linux only: on
/// macOS the plugin then holds a thread and a main-loop timer per notification
/// until it leaves Notification Center, and nothing can remove it from there.
#[cfg_attr(target_os = "macos", allow(dead_code))]
fn report_notification_clicks(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.notification().on_action(move |performed| {
        if performed.action_id() != "tap" {
            return;
        }
        let notification = performed.notification();
        let id = notification.map(|n| n.id());
        let page = notification
            .and_then(|n| n.extra().get(NOTIFICATION_PAGE_KEY))
            .and_then(|page| page.as_str())
            .map(str::to_string);
        let inner = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            if let Some(page) = page {
                show_page(&inner, &page);
                return;
            }
            if let Some(w) = inner.get_webview_window("main") {
                bring_to_front(&w);
            }
            if let Some(id) = id {
                let _ = inner.emit_to("main", NOTIFICATION_CLICK_EVENT, id);
            }
        });
    });
}

// ── The server's notifications, which the shell shows itself ─────────────────

/// The store key of the dashboard's notification choices
/// (`desktop_set_notification_choices`).
const NOTIFICATION_CHOICES_KEY: &str = "notificationChoices";

/// Which of the server's notifications to show, as the dashboard window chose
/// them: the events each project's bell picked, by project id, and the events
/// off for every project. A project with no entry notifies on the events the
/// server marks `defaultOn`.
#[derive(Debug, Default, Clone, PartialEq, serde::Deserialize, serde::Serialize)]
struct NotificationChoices {
    #[serde(default)]
    projects: HashMap<String, Vec<String>>,
    #[serde(default)]
    muted: Vec<String>,
}

impl NotificationChoices {
    /// These choices with only the entries of real project ids (digits).
    fn of_projects(mut self) -> Self {
        self.projects.retain(|id, _| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()));
        self
    }
}

#[derive(Default)]
struct NotificationChoicesState(Mutex<NotificationChoices>);

/// One notification the server renders for the shell (`/api/desktop/notifications`).
#[derive(Debug, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServerNotification {
    #[serde(rename = "type")]
    kind: String,
    project_id: Option<u64>,
    title: String,
    body: String,
    path: Option<String>,
    #[serde(default)]
    default_on: bool,
}

/// Whether `choices` show `notification`.
fn notification_wanted(choices: &NotificationChoices, notification: &ServerNotification) -> bool {
    if choices.muted.contains(&notification.kind) {
        return false;
    }
    let Some(project_id) = notification.project_id else {
        return true;
    };
    match choices.projects.get(&project_id.to_string()) {
        Some(events) => events.contains(&notification.kind),
        None => notification.default_on,
    }
}

/// Keep the dashboard's notification choices, for this run and the next start.
#[tauri::command]
fn desktop_set_notification_choices(app: tauri::AppHandle, choices: NotificationChoices) {
    let choices = choices.of_projects();
    let Some(state) = app.try_state::<NotificationChoicesState>() else {
        return;
    };
    {
        let mut current = state.0.lock().unwrap();
        if *current == choices {
            return;
        }
        *current = choices.clone();
    }
    if let (Ok(store), Ok(value)) = (app.store(STORE_FILE), serde_json::to_value(&choices)) {
        store.set(NOTIFICATION_CHOICES_KEY, value);
        let _ = store.save();
    }
}

/// The notification choices kept from the last time the dashboard gave them.
fn kept_notification_choices(app: &AppHandle) -> NotificationChoices {
    app.store(STORE_FILE)
        .ok()
        .and_then(|store| store.get(NOTIFICATION_CHOICES_KEY))
        .and_then(|value| serde_json::from_value::<NotificationChoices>(value).ok())
        .map(NotificationChoices::of_projects)
        .unwrap_or_default()
}

/// Show a notification the server sent, when the choices want it and the
/// dashboard window is not in front: the page itself tells what happens
/// while the user looks at it.
fn show_server_notification(app: &AppHandle, notification: ServerNotification) {
    let wanted = app
        .try_state::<NotificationChoicesState>()
        .map_or(true, |choices| notification_wanted(&choices.0.lock().unwrap(), &notification));
    if !wanted || main_window_in_front(app) {
        return;
    }
    // Titled with the app's name: the server's title is the dashboard's, for a browser tab, and the facts are its body.
    let _ = show_notification(app, APP_NAME, &notification.body, None, notification.path.as_deref());
}

/// How long the notification stream may stay silent before the shell connects
/// again: the server sends a heartbeat every 15 seconds.
const NOTIFICATION_STREAM_IDLE: Duration = Duration::from_secs(60);

/// The pauses before the shell connects again to a stream that ended or never
/// answered: the first, then doubled up to the last.
const NOTIFICATION_RETRY_FIRST: Duration = Duration::from_secs(2);
const NOTIFICATION_RETRY_LAST: Duration = Duration::from_secs(60);

/// Call `on_data` with the data of each event of a `text/event-stream`, until
/// it ends. Comment lines (the heartbeats) and the other fields are skipped.
fn read_event_stream(reader: impl std::io::BufRead, mut on_data: impl FnMut(&str)) -> std::io::Result<()> {
    let mut data: Vec<String> = Vec::new();
    for line in reader.lines() {
        let line = line?;
        let line = line.strip_suffix('\r').unwrap_or(&line);
        if line.is_empty() {
            if !data.is_empty() {
                on_data(&data.join("\n"));
                data.clear();
            }
        } else if let Some(value) = line.strip_prefix("data:") {
            data.push(value.strip_prefix(' ').unwrap_or(value).to_string());
        }
    }
    Ok(())
}

/// Follow the server's notification stream on `port` with `token` until it
/// ends, showing each notification (`show_server_notification`). `answered`
/// turns true once the server answered with the stream; `Ok` when it then
/// ended cleanly.
fn follow_notification_stream(app: &AppHandle, port: u16, token: &str, answered: &mut bool) -> Result<(), String> {
    use std::io::{BufRead, Write};
    let mut stream = connect_proving_token(port, token)?;
    let _ = stream.set_read_timeout(Some(NOTIFICATION_STREAM_IDLE));
    let request = format!(
        "GET /api/desktop/notifications HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nx-piwi-token: {token}\r\n\
         Accept: text/event-stream\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).map_err(|e| e.to_string())?;
    let mut reader = std::io::BufReader::new(stream);
    let mut status = String::new();
    reader.read_line(&mut status).map_err(|e| e.to_string())?;
    if !status.contains(" 200 ") {
        return Err(format!("the notification stream answered {}", status.trim()));
    }
    *answered = true;
    // The head ends at the first empty line; HTTP/1.0 sends the body as is.
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header).map_err(|e| e.to_string())? == 0 || header.trim().is_empty() {
            break;
        }
    }
    read_event_stream(reader, |data| {
        if run_target::take_server_command(app, data) {
            return;
        }
        show_or_log_notification(app, data);
    })
    .map_err(|e| e.to_string())
}

/// Show a notification the server streamed, or log one the shell cannot read.
fn show_or_log_notification(app: &AppHandle, data: &str) {
    match serde_json::from_str::<ServerNotification>(data) {
        Ok(notification) => show_server_notification(app, notification),
        Err(e) => {
            if let Some(log) = app.try_state::<LogFile>() {
                append_log(&log.0, &format!("unreadable notification from the server: {e}"));
            }
        }
    }
}

/// Show the server's notifications for as long as the app runs, whether or
/// not the dashboard page is loaded: the stream is followed again whenever it
/// ends, as soon as the server answers its readiness probe (`health_ok`), so a
/// server restart loses only what happened while it was down. A stream the
/// server refuses is asked for again less and less often.
fn follow_notifications(app: AppHandle, port: u16, token: String, shutting_down: Arc<AtomicBool>) {
    std::thread::spawn(move || {
        let mut retry = NOTIFICATION_RETRY_FIRST;
        let mut last_error: Option<String> = None;
        while !shutting_down.load(Ordering::SeqCst) {
            if !health_ok(port, &token) {
                std::thread::sleep(NOTIFICATION_RETRY_FIRST);
                continue;
            }
            // The server keeps no key: each start of it gets the kept one back.
            run_target::hand_kept_key(&app);
            let mut answered = false;
            let outcome = follow_notification_stream(&app, port, &token, &mut answered);
            if answered {
                retry = NOTIFICATION_RETRY_FIRST;
            }
            match outcome {
                Ok(()) => last_error = None,
                Err(e) => {
                    if last_error.as_deref() != Some(e.as_str()) {
                        if let Some(log) = app.try_state::<LogFile>() {
                            append_log(&log.0, &format!("notification stream: {e}"));
                        }
                        last_error = Some(e);
                    }
                }
            }
            std::thread::sleep(retry);
            if !answered {
                retry = (retry * 2).min(NOTIFICATION_RETRY_LAST);
            }
        }
    });
}

/// Append a line reported by the webview to the server log. The dashboard runs
/// in a separate webview process whose console never reaches the Node sidecar's
/// stdout, so front-end runtime errors — uncaught exceptions, promise
/// rejections, CSP violations, `console.error` — are invisible in a shipped
/// build. The desktop error bridge (`app/plugins/desktop.client.ts`) routes them
/// here so they land in the same `logs/server.log` a user can already open from
/// the tray, leaving a trace on disk for a reported issue. `level` tags the line
/// (`error`/`warn`/other); the message is length-capped (see `clamp_log_line`).
#[tauri::command]
fn desktop_log(app: tauri::AppHandle, level: String, message: String) {
    let Some(log) = app.try_state::<LogFile>() else {
        return;
    };
    let tag = match level.as_str() {
        "error" => "[webview:err]",
        "warn" => "[webview:warn]",
        _ => "[webview]",
    };
    append_log(&log.0, &format!("{tag} {}", clamp_log_line(&message)));
}

/// Decode standard base64 (with or without `=` padding) into raw bytes.
///
/// Binary downloads cross the IPC boundary as base64 because a `Vec<u8>` is
/// serialized as a JSON array of numbers, which costs several times the payload
/// size for an archive of any real weight.
fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    fn sextet(c: u8) -> Result<u32, String> {
        match c {
            b'A'..=b'Z' => Ok((c - b'A') as u32),
            b'a'..=b'z' => Ok((c - b'a') as u32 + 26),
            b'0'..=b'9' => Ok((c - b'0') as u32 + 52),
            b'+' => Ok(62),
            b'/' => Ok(63),
            _ => Err("invalid base64 character".to_string()),
        }
    }

    let cleaned: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace() && *b != b'=')
        .collect();

    let mut out = Vec::with_capacity(cleaned.len() / 4 * 3);
    for chunk in cleaned.chunks(4) {
        if chunk.len() == 1 {
            return Err("truncated base64 input".to_string());
        }
        let mut acc: u32 = 0;
        for (i, byte) in chunk.iter().enumerate() {
            acc |= sextet(*byte)? << (18 - 6 * i);
        }
        let produced = chunk.len() - 1;
        for i in 0..produced {
            out.push(((acc >> (16 - 8 * i)) & 0xff) as u8);
        }
    }
    Ok(out)
}

/// Write `bytes` into `dir` under `name` without ever overwriting an existing
/// file. Tries the plain name first, then inserts a ` (n)` counter before the
/// extension — the disambiguation a browser applies — retrying on collision.
/// `create_new` makes each attempt atomic (no check-then-write race), so the
/// caller-controlled bytes of a download can never replace a file already on
/// disk, e.g. clobber or trojan an installer/DLL the user already trusts.
fn write_new_download(dir: &Path, name: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    use std::io::Write as _;
    let (path, mut file) = create_new_download(dir, name)?;
    file.write_all(bytes).map_err(|e| e.to_string())?;
    Ok(path)
}

/// Create a new file in `dir` for a download named `name`, never replacing one
/// that exists (see [`write_new_download`]), and return its path and handle.
fn create_new_download(dir: &Path, name: &str) -> Result<(PathBuf, std::fs::File), String> {
    let as_path = Path::new(name);
    let stem = as_path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "download".to_string());
    let ext = as_path.extension().map(|e| e.to_string_lossy().to_string());
    for n in 0..=1000 {
        let candidate_name = if n == 0 {
            name.to_string()
        } else if let Some(ext) = &ext {
            format!("{stem} ({n}).{ext}")
        } else {
            format!("{stem} ({n})")
        };
        let candidate = dir.join(&candidate_name);
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&candidate) {
            Ok(file) => return Ok((candidate, file)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.to_string()),
        }
    }
    Err("could not find an unused download filename".to_string())
}

/// Write a file the webview fetched to the user's Downloads folder and reveal it.
/// Returns the saved path. The name is reduced to its base component so a caller
/// can't traverse out of the Downloads directory, and an existing file is never
/// overwritten — a name collision is disambiguated with a ` (n)` suffix.
///
/// `encoding` selects how `contents` is interpreted: omitted or `"utf8"` writes
/// the string as-is, `"base64"` decodes it first so archives, PDFs and images
/// land on disk intact.
#[tauri::command]
fn desktop_save_download(
    app: tauri::AppHandle,
    filename: String,
    contents: String,
    encoding: Option<String>,
) -> Result<String, String> {
    let dir = app.path().download_dir().map_err(|e| e.to_string())?;
    let name = download_file_name(&filename);

    let bytes = match encoding.as_deref() {
        Some("base64") => decode_base64(&contents)?,
        _ => contents.into_bytes(),
    };
    let target = write_new_download(&dir, &name, &bytes)?;

    let _ = app.opener().reveal_item_in_dir(&target);
    Ok(node_path(&target))
}

/// The base name of a file the webview asks to save, so it cannot leave the
/// Downloads folder; `download` when it has none.
fn download_file_name(filename: &str) -> String {
    Path::new(filename)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "download".to_string())
}

/// Download a dashboard URL into the user's Downloads folder and reveal it;
/// returns the saved path. The shell requests it from its own server with the
/// app's token and streams the answer to disk, so the file neither crosses IPC
/// nor sits whole in the webview. The URL must be on the sidecar's exact origin
/// (`is_sidecar_url`); the name is reduced as for `desktop_save_download`.
#[tauri::command]
async fn desktop_download(app: tauri::AppHandle, url: String, filename: String) -> Result<String, String> {
    let parsed = tauri::Url::parse(&url).map_err(|e| e.to_string())?;
    let (port, token) = {
        let server = app.state::<mcp_clients::ServerInfo>();
        (server.port, server.token.clone())
    };
    if !is_sidecar_url(&parsed, port) {
        return Err("unsupported url".into());
    }
    let dir = app.path().download_dir().map_err(|e| e.to_string())?;
    let name = download_file_name(&filename);
    let target = request_target(&parsed);
    let saved = tauri::async_runtime::spawn_blocking(move || {
        // The token goes only to the server this launch spawned.
        if !health_ok(port, &token) {
            return Err("the local server is not answering".to_string());
        }
        stream_download(port, &token, &target, &dir, &name)
    })
    .await
    .map_err(|e| e.to_string())??;
    let _ = app.opener().reveal_item_in_dir(&saved);
    Ok(node_path(&saved))
}

/// The request target of `url`: its path and query.
fn request_target(url: &tauri::Url) -> String {
    match url.query() {
        Some(query) => format!("{}?{query}", url.path()),
        None => url.path().to_string(),
    }
}

/// The most a response head may hold before the download gives up on it.
const MAX_RESPONSE_HEAD: usize = 64 * 1024;

/// How long a download waits on the server between two reads: an export is
/// built whole before its first byte is sent.
const DOWNLOAD_READ_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// GET `target` from the bundled server on `port` with `token` and stream a
/// 200's body into a new file of `dir` (see [`create_new_download`]). The
/// request carries the `Sec-Fetch-*` headers of the page's own `fetch`, so a
/// route that refuses browsers (`isBrowserRequest`) refuses it too. Any other
/// status is an error carrying the server's message. A transfer that fails, or
/// ends short of its `Content-Length`, removes the partial file.
fn stream_download(port: u16, token: &str, target: &str, dir: &Path, name: &str) -> Result<PathBuf, String> {
    use std::io::{Read, Write};
    let mut stream = connect_proving_token(port, token)?;
    let _ = stream.set_read_timeout(Some(DOWNLOAD_READ_TIMEOUT));
    let request = format!(
        "GET {target} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nx-piwi-token: {token}\r\n\
         Sec-Fetch-Site: same-origin\r\nSec-Fetch-Mode: cors\r\nSec-Fetch-Dest: empty\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).map_err(|e| e.to_string())?;

    let mut received = Vec::new();
    let mut chunk = [0u8; 8192];
    let split = loop {
        if let Some(split) = received.windows(4).position(|w| w == b"\r\n\r\n") {
            break split;
        }
        if received.len() > MAX_RESPONSE_HEAD {
            return Err("the local server sent an incomplete response".into());
        }
        let n = stream.read(&mut chunk).map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("the local server sent an incomplete response".into());
        }
        received.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8_lossy(&received[..split]).to_string();
    if !head.lines().next().is_some_and(|status| status.contains(" 200 ")) {
        let _ = (&mut stream).take(MAX_RESPONSE_HEAD as u64).read_to_end(&mut received);
        return Err(crate::repro::http_body(&received).err().unwrap_or_else(|| "the download failed".into()));
    }
    let expected = head.lines().skip(1).find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.trim().eq_ignore_ascii_case("content-length").then(|| value.trim().parse::<u64>().ok())?
    });

    let (path, mut file) = create_new_download(dir, name)?;
    let body_start = &received[split + 4..];
    let copied = file
        .write_all(body_start)
        .and_then(|()| std::io::copy(&mut stream, &mut file))
        .and_then(|rest| file.flush().map(|()| body_start.len() as u64 + rest));
    let outcome = match copied {
        Ok(written) if expected.is_some_and(|length| length != written) => {
            Err("the download ended before the whole file arrived".to_string())
        }
        Ok(_) => Ok(()),
        Err(e) => Err(e.to_string()),
    };
    if let Err(message) = outcome {
        drop(file);
        let _ = std::fs::remove_file(&path);
        return Err(message);
    }
    Ok(path)
}

// ── Leaving the app while local test runs are in flight ───────────────────────

/// What stopping the local runs is for, which the question about them says: quitting, updating or restarting.
#[derive(Clone, Copy)]
pub(crate) enum StopRunsFor {
    Quit,
    Update,
    Restart,
}

impl StopRunsFor {
    /// The counted message of the question's body.
    fn message(self) -> &'static str {
        match self {
            StopRunsFor::Quit => "shell_runsGoingQuit",
            StopRunsFor::Update => "shell_runsGoingUpdate",
            StopRunsFor::Restart => "shell_runsGoingRestart",
        }
    }
}

/// Every way out of the app stops the local runs going (their processes die with it,
/// `LocalRuns::kill_all`), so each exit path asks first while any is going:
/// `proceed` runs at once when nothing is active, and only on confirmation
/// otherwise. `title` and `confirm_label` name the question and its confirm button,
/// and `what` says what stops the runs, in the shell's language.
///
/// The callback form keeps the event loop free — a blocking dialog here would
/// freeze the very window the question is about.
pub(crate) fn confirm_stopping_local_runs(
    app: &AppHandle,
    title: &str,
    what: StopRunsFor,
    confirm_label: &str,
    proceed: impl FnOnce() + Send + 'static,
) {
    ask_stopping_local_runs(app, title, what, confirm_label, move |go| {
        if go {
            proceed();
        }
    });
}

/// `confirm_stopping_local_runs`, with the answer: `true` when nothing runs or the person confirmed, `false` on
/// Cancel.
pub(crate) fn ask_stopping_local_runs(
    app: &AppHandle,
    title: &str,
    what: StopRunsFor,
    confirm_label: &str,
    answer: impl FnOnce(bool) + Send + 'static,
) {
    let active = app
        .try_state::<runner::LocalRuns>()
        .map(|runs| runs.active_count())
        .unwrap_or(0);
    if active == 0 {
        answer(true);
        return;
    }
    let words = shell_words::shell_words(app);
    app.dialog()
        .message(words.count(what.message(), active, &[]))
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            confirm_label.into(),
            words.say("shell_cancel", &[]),
        ))
        .show(answer);
}

/// The question asked before quitting stops local runs, titled with the app's name.
fn quit_question(words: &shell_words::ShellWords, app_name: &str) -> String {
    words.say("shell_quitQuestion", &[("app", app_name)])
}

/// Quit the app called `app_name`, asking first while local test runs are going:
/// the tray's Quit and, on macOS, the app menu's.
pub(crate) fn quit_after_confirming(app: &AppHandle, app_name: &str) {
    let handle = app.clone();
    let words = shell_words::shell_words(app);
    confirm_stopping_local_runs(
        app,
        &quit_question(&words, app_name),
        StopRunsFor::Quit,
        &words.say("shell_quitButton", &[]),
        move || {
            handle.exit(0);
        },
    );
}

/// What the desktop app's questions call it ([`quit_question`]).
const DESKTOP_APP_NAME: &str = APP_NAME;

/// Ids of the app menu's own items (see `app_menu`).
pub(crate) const APP_MENU_QUIT_ID: &str = "app-menu-quit";
const APP_MENU_SETTINGS_ID: &str = "app-menu-settings";
const APP_MENU_IMPORT_ID: &str = "app-menu-import";
const APP_MENU_BACK_ID: &str = "app-menu-back";
const APP_MENU_FORWARD_ID: &str = "app-menu-forward";
const APP_MENU_DOCS_ID: &str = "app-menu-docs";
const APP_MENU_ISSUE_ID: &str = "app-menu-issue";
const APP_MENU_LOGS_ID: &str = "app-menu-logs";

/// Where Help › Piwi documentation and Help › Report an issue go.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const DOCS_URL: &str = "https://piwitests.dev/features/desktop";
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const NEW_ISSUE_URL: &str = "https://github.com/PiwiTests/piwi/issues/new";

/// Event the shell emits to the dashboard window with an app-relative path to
/// show (`app/plugins/desktop-open-page.client.ts`).
const OPEN_PAGE_EVENT: &str = "piwi:open-page";

/// What an item of the app menu does.
#[derive(Debug, PartialEq)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
enum AppMenuAction {
    Quit,
    OpenPage(&'static str),
    Import,
    History(&'static str),
    OpenUrl(&'static str),
    ShowLogs,
}

/// The action of the app menu item `id`, `None` for any other menu's item.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn app_menu_action(id: &str) -> Option<AppMenuAction> {
    match id {
        APP_MENU_QUIT_ID => Some(AppMenuAction::Quit),
        APP_MENU_SETTINGS_ID => Some(AppMenuAction::OpenPage("/settings")),
        APP_MENU_IMPORT_ID => Some(AppMenuAction::Import),
        APP_MENU_BACK_ID => Some(AppMenuAction::History("back")),
        APP_MENU_FORWARD_ID => Some(AppMenuAction::History("forward")),
        APP_MENU_DOCS_ID => Some(AppMenuAction::OpenUrl(DOCS_URL)),
        APP_MENU_ISSUE_ID => Some(AppMenuAction::OpenUrl(NEW_ISSUE_URL)),
        APP_MENU_LOGS_ID => Some(AppMenuAction::ShowLogs),
        _ => None,
    }
}

/// Run an app menu item's action.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn run_app_menu_action(app: &AppHandle, app_name: &str, action: AppMenuAction) {
    match action {
        AppMenuAction::Quit => quit_after_confirming(app, app_name),
        AppMenuAction::OpenPage(path) => show_page(app, path),
        AppMenuAction::Import => pick_files_to_open(app),
        AppMenuAction::History(direction) => {
            // The window the user is in: the dashboard, a trace or a run's output.
            if let Some(w) = app.webview_windows().into_values().find(|w| w.is_focused().unwrap_or(false)) {
                let _ = w.eval(&format!("history.{direction}()"));
            }
        }
        AppMenuAction::OpenUrl(url) => {
            let _ = app.opener().open_url(url, None::<&str>);
        }
        AppMenuAction::ShowLogs => reveal_log(app),
    }
}

/// Reveal the server log in the file manager, off the main thread: on Linux
/// the reveal waits on the file manager over D-Bus.
pub(crate) fn reveal_log(app: &AppHandle) {
    let Some(log) = app.try_state::<LogFile>().map(|l| l.0.clone()) else {
        return;
    };
    let handle = app.clone();
    std::thread::spawn(move || {
        let _ = handle.opener().reveal_item_in_dir(&log);
    });
}

/// Ask for Playwright archives and bug reports to open, then hand them to the
/// dashboard as the OS hands it a file (`queue_open_files`), which offers to
/// import them: the macOS menu's File › Import, and Ctrl+O on Windows and
/// Linux (`desktop_pick_files_to_open`).
fn pick_files_to_open(app: &AppHandle) {
    static PICKING: AtomicBool = AtomicBool::new(false);
    // One picker at a time, in front of the dashboard window.
    if PICKING.swap(true, Ordering::SeqCst) {
        return;
    }
    let handle = app.clone();
    let mut dialog = app
        .dialog()
        .file()
        .add_filter("Playwright archives and Piwi bug reports", &["zip", "piwibug"]);
    if let Some(w) = app.get_webview_window("main") {
        dialog = dialog.set_parent(&w);
    }
    dialog.pick_files(move |files| {
        PICKING.store(false, Ordering::SeqCst);
        let paths: Vec<String> = files
            .into_iter()
            .flatten()
            .filter_map(|f| f.into_path().ok())
            .map(|p| p.to_string_lossy().to_string())
            .filter(|p| is_opened_file(p))
            .collect();
        if paths.is_empty() {
            return;
        }
        queue_open_files(&handle, paths);
        if let Some(w) = handle.get_webview_window("main") {
            bring_to_front(&w);
        }
    });
}

/// Ctrl+O in the dashboard window on Windows and Linux: what the macOS menu's
/// File › Import does ([`pick_files_to_open`]).
#[tauri::command]
fn desktop_pick_files_to_open(app: tauri::AppHandle) {
    pick_files_to_open(&app);
}

/// The app menu's Quit (Cmd+Q): it goes through [`quit_after_confirming`].
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn quit_menu_item<R: tauri::Runtime>(
    app: &AppHandle<R>,
    app_name: &str,
) -> tauri::Result<tauri::menu::MenuItem<R>> {
    MenuItemBuilder::with_id(APP_MENU_QUIT_ID, shell_words::shell_words(app).say("shell_quit", &[("app", app_name)]))
        .accelerator("CmdOrCtrl+Q")
        .build(app)
}

/// Swap the predefined Quit at the end of the app submenu for [`quit_menu_item`].
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn replace_quit<R: tauri::Runtime>(
    app: &AppHandle<R>,
    submenu: &tauri::menu::Submenu<R>,
    app_name: &str,
) -> tauri::Result<()> {
    use tauri::menu::MenuItemKind;

    if let Some(MenuItemKind::Predefined(quit)) = submenu.items()?.last() {
        if quit.text().is_ok_and(|text| text.starts_with("Quit")) {
            submenu.remove(quit)?;
        }
    }
    submenu.append(&quit_menu_item(app, app_name)?)
}

/// The macOS app menu: Tauri's default menu with Piwi's own items, which
/// [`run_app_menu_action`] runs. Settings… (Cmd+,) in the app menu; its Quit
/// (Cmd+Q) goes through [`quit_after_confirming`], since the predefined Quit
/// sends `terminate:`, which no `ExitRequested` precedes, so nothing could ask
/// first. File › Import Playwright report… (Cmd+O); View › Back and Forward
/// (Cmd+[ and Cmd+]); Help › Piwi documentation, Report an issue and Show logs.
/// Built on every platform so it is type-checked everywhere; only macOS
/// installs it.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn app_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItemKind, PredefinedMenuItem};

    let item = |id: &str, text: &str, accelerator: Option<&str>| {
        let builder = MenuItemBuilder::with_id(id, text);
        match accelerator {
            Some(accelerator) => builder.accelerator(accelerator),
            None => builder,
        }
        .build(app)
    };
    let app_name = app.package_info().name.clone();
    let menu = Menu::default(app)?;
    for entry in menu.items()? {
        let MenuItemKind::Submenu(submenu) = entry else {
            continue;
        };
        let title = submenu.text()?;
        if title == app_name {
            // After About and its separator, where macOS applications put Settings.
            submenu.insert(&item(APP_MENU_SETTINGS_ID, "Settings…", Some("CmdOrCtrl+,"))?, 2)?;
            submenu.insert(&PredefinedMenuItem::separator(app)?, 3)?;
            replace_quit(app, &submenu, &app_name)?;
        } else if title == "File" {
            submenu.insert(&item(APP_MENU_IMPORT_ID, "Import Playwright report…", Some("CmdOrCtrl+O"))?, 0)?;
            submenu.insert(&PredefinedMenuItem::separator(app)?, 1)?;
        } else if title == "View" {
            submenu.insert(&item(APP_MENU_BACK_ID, "Back", Some("CmdOrCtrl+["))?, 0)?;
            submenu.insert(&item(APP_MENU_FORWARD_ID, "Forward", Some("CmdOrCtrl+]"))?, 1)?;
            submenu.insert(&PredefinedMenuItem::separator(app)?, 2)?;
        } else if title == "Help" {
            submenu.append(&item(APP_MENU_DOCS_ID, "Piwi documentation", None)?)?;
            submenu.append(&item(APP_MENU_ISSUE_ID, "Report an issue", None)?)?;
            submenu.append(&PredefinedMenuItem::separator(app)?)?;
            submenu.append(&item(APP_MENU_LOGS_ID, "Show logs", None)?)?;
        }
    }
    Ok(menu)
}

/// The window-close variant of the question above.
///
/// Reports whether the close has to be held back: `true` once the question is on
/// screen, `false` when the close may proceed — nothing is running, or the user
/// has already agreed to stop it. Confirming closes the window again, which runs
/// the normal exit path; `QuitConfirmed` is what tells that close apart from the
/// one the user made.
fn hold_close_for_local_runs(window: &tauri::Window, app_name: &str) -> bool {
    let confirmed = window
        .try_state::<QuitConfirmed>()
        .is_some_and(|s| s.0.load(Ordering::SeqCst));
    if confirmed {
        return false;
    }
    let active = window
        .try_state::<runner::LocalRuns>()
        .map(|runs| runs.active_count())
        .unwrap_or(0);
    if active == 0 {
        return false;
    }

    let target = window.clone();
    let words = shell_words::shell_words(window.app_handle());
    confirm_stopping_local_runs(
        window.app_handle(),
        &quit_question(&words, app_name),
        StopRunsFor::Quit,
        &words.say("shell_quitButton", &[]),
        move || {
            if let Some(state) = target.try_state::<QuitConfirmed>() {
                state.0.store(true, Ordering::SeqCst);
            }
            let _ = target.close();
        },
    );
    true
}

/// e2e-only capability granting the Playwright plugin's `pw_result` callback
/// command to the loopback origin the dashboard is served from. Added at runtime
/// (see `add_capability`) so it never ships in production installers.
#[cfg(feature = "e2e-testing")]
const E2E_PLAYWRIGHT_CAPABILITY: &str = r#"{
  "identifier": "e2e-playwright",
  "description": "e2e test builds only: let the Playwright-driven dashboard post results back to the control plugin.",
  "windows": ["main"],
  "remote": { "urls": ["http://localhost:*", "http://127.0.0.1:*"] },
  "permissions": ["playwright:default"]
}"#;

// After the commands it registers, whose macros it reaches by their position in this file.
mod runner_app;

pub fn run() {
    // Windows: a stop request for a local run starts a short-lived copy of this
    // binary to deliver the Ctrl+C (see interrupt.rs). Handled first — it never
    // opens a window or reaches the running instance.
    #[cfg(windows)]
    {
        let args: Vec<String> = std::env::args().skip(1).collect();
        if args.first().map(String::as_str) == Some(interrupt::HELPER_ARG) {
            interrupt::run_helper(args.get(1).map(String::as_str));
        }
    }

    // The app's context, made once: the macro embeds the bundle's Info.plist, which one crate holds a single copy of.
    let mut context = tauri::generate_context!();

    // Piwi Runner is this same crate built with the `runner` feature: it has its own entry, with no server or reporter
    // discovery file (`runner_app`).
    if cfg!(feature = "runner") {
        runner_app::run(context);
        return;
    }

    let args = args_to_act_on(std::env::args().collect());

    // Claude Desktop only loads stdio MCP servers, so its one-click setup points
    // it at this same binary in bridge mode: it proxies MCP over stdin/stdout to
    // the running app's /mcp endpoint. Handled before the app starts — no window,
    // no tray icon, no second server, and no hand-off to the running instance.
    if args.iter().skip(1).any(|a| mcp_stdio::is_bridge_arg(a)) {
        mcp_stdio::run_bridge();
        return;
    }

    // Start on login passes --hidden: the app starts in the tray.
    let launched_hidden = args.iter().any(|a| a == "--hidden");
    if launched_hidden {
        create_main_window_hidden(context.config_mut());
    }

    // Debug mode: `--devtools` (or `--debug`) on the command line, or a truthy
    // `PIWI_DEBUG` env value. Opens the webview inspector so web runtime errors
    // can be inspected live in a shipped build (see the setup hook and
    // `desktop_open_window`). Off by default — a normal launch is unchanged.
    let debug_mode = debug_mode_requested(
        args.iter().map(String::as_str),
        std::env::var("PIWI_DEBUG").ok().as_deref(),
    );

    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            // A second launch just focuses the running window (never a 2nd
            // server) — and forwards any archives it was asked to open.
            let args = args_to_act_on(args);
            queue_open_files(app, collect_open_args(args.iter().skip(1).map(String::as_str), Some(Path::new(&cwd))));
            if let Some(w) = app.get_webview_window("main") {
                bring_to_front(&w);
            }
        }))
        // `piwi://open/<page>` links (`open_links`). Registered after
        // single-instance, which hands it a second launch's link.
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--hidden"]),
        ))
        .plugin(tauri_plugin_notification::init())
        // Every window opens where it was last left, the run-time ones by kind
        // (`window_state_key`). Registered before the dashboard window exists.
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(WINDOW_STATE_FLAGS)
                .map_label(window_state_key)
                .build(),
        )
        // The dashboard window, which holds the IPC bridge, stays on the app's
        // own pages and the sidecar's origin (`main_window_may_navigate`).
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("piwi-navigation")
                .on_navigation(|webview, url| {
                    let dev_url = if tauri::is_dev() {
                        webview.config().build.dev_url.as_ref()
                    } else {
                        None
                    };
                    webview.label() != "main"
                        || main_window_may_navigate(url, live_sidecar_port(webview.app_handle()), dev_url)
                })
                .on_page_load(|webview, payload| {
                    if webview.label() == "main" && payload.event() == tauri::webview::PageLoadEvent::Finished {
                        reapply_splash_status(webview);
                    }
                    // A run's output window outlives a reload of the dashboard
                    // window: the next page takes its runs back and feeds it again.
                    if webview.label() == "main"
                        && payload.event() == tauri::webview::PageLoadEvent::Started
                    {
                        // A link waits for the new page to listen.
                        if let Some(linked) = webview.try_state::<LinkedPage>() {
                            linked.page_unloads();
                        }
                    }
                })
                .build(),
        );

    // e2e builds embed the Playwright control plugin so a test runner can drive
    // the real webview over a local socket. Gated behind the `e2e-testing`
    // feature so it is never present in shipped installers.
    #[cfg(feature = "e2e-testing")]
    {
        builder = builder.plugin(tauri_plugin_playwright::init());
    }

    // Update support exists only in builds made with the signing key: CI then
    // applies an updater overlay (tauri.updater.conf.json for .msi,
    // tauri.updater.nsis.conf.json for the per-user .exe), which is what puts an
    // `updater` entry in the compiled config. Without it the plugin stays out
    // entirely and the update commands report "unsupported".
    let updater_supported = context.config().plugins.0.contains_key("updater");
    if updater_supported {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }

    builder
        .invoke_handler(tauri::generate_handler![
            desktop_get_service_settings,
            desktop_get_language,
            desktop_set_language,
            desktop_set_run_in_background,
            desktop_set_start_on_login,
            desktop_set_server_port,
            desktop_set_retention_days,
            desktop_open_external,
            desktop_open_in_ide,
            desktop_open_window,
            desktop_open_output_window,
            desktop_open_page_window,
            desktop_open_runs_window,
            desktop_close_output_window,
            desktop_close_other_output_windows,
            desktop_bring_to_front,
            desktop_notify,
            desktop_log,
            desktop_save_download,
            desktop_download,
            desktop_pick_folder,
            desktop_pick_import_files,
            desktop_pick_files_to_open,
            desktop_inspect_folder,
            desktop_find_importable_runs,
            desktop_check_project_folder,
            desktop_suggest_project_folders,
            desktop_get_project_link,
            desktop_folder_projects,
            desktop_set_project_link,
            desktop_run_local_tests,
            desktop_stop_local_tests,
            desktop_local_runs,
            desktop_team_environments,
            desktop_environment_run_settings,
            desktop_keep_run_target_key,
            desktop_forget_run_target,
            desktop_request_folders,
            desktop_find_request_folders,
            desktop_link_request_folder,
            desktop_unlink_request_folder,
            desktop_link_team_project,
            desktop_run_requested_tests,
            desktop_run_repro,
            desktop_reproduce_here,
            desktop_bisect_here,
            desktop_flake_lab_here,
            desktop_flake_lab_job,
            desktop_check_local_specs,
            desktop_check_local_env,
            desktop_take_pending_open_files,
            desktop_take_linked_page,
            desktop_mcp_clients,
            desktop_mcp_connect,
            desktop_mcp_disconnect,
            desktop_mcp_reveal,
            desktop_skills_read,
            desktop_skills_write,
            desktop_check_update,
            desktop_get_release_notes,
            desktop_install_update,
            desktop_restart_app,
            desktop_get_update_settings,
            desktop_set_update_notification,
            desktop_set_notification_choices,
            desktop_set_run_progress
        ])
        .manage(ServerProcess::default())
        .manage(ServerGaveUp::default())
        .manage(runner::LocalRuns::default())
        .manage(run_target::KeptKey::default())
        .manage(run_target::RequestedRuns::default())
        .manage(run_target::FoundFolders::default())
        .manage(TrayStatus::default())
        .manage(QuitConfirmed::default())
        .manage(PendingOpenFiles::default())
        .manage(LinkedPage::default())
        .manage(updates::UpdaterSupport(updater_supported))
        .manage(updates::TrayUpdateBusy::default())
        .manage(updates::PendingUpdate::default())
        .manage(updates::ReleaseNotesState::default())
        .setup(move |app| {
            // --- data locations (survive app updates; outside the read-only bundle) ---
            let app_data_dir = app.path().app_data_dir()?;
            // Holds the encryption key, the access token and the database.
            private_fs::create_private_dir(&app_data_dir)?;
            worktree::discard_leftover_worktrees(&app_data_dir);
            let data_dir = app_data_dir.join(".data");
            let storage_dir = data_dir.join("storage");
            // Setting PIWI_DATABASE_PATH disables the server's own auto-mkdir, and
            // libSQL will not create the DB's parent dir — so create it here.
            std::fs::create_dir_all(&storage_dir)?;
            let db_path = data_dir.join("piwi.db");

            // Server logs go to a file so failures are visible in a windowed
            // (console-less) release build: logs/server.log, which the tray's
            // Show logs reveals.
            let log_dir = app_data_dir.join("logs");
            let _ = std::fs::create_dir_all(&log_dir);
            let log_path = log_dir.join("server.log");
            append_log(&log_path, "----- launch -----");

            // Share the log path with the webview error bridge (`desktop_log`)
            // and record whether this is a debug launch (for the aux-window opener).
            app.manage(LogFile(log_path.clone()));
            app.manage(DebugMode(debug_mode));
            run_target::sweep_leftover_request_dirs(app.handle());
            app.manage(session::Session::new(
                app.get_webview_window("main").and_then(|w| w.url().ok()),
                app.config().build.dev_url.as_ref().filter(|_| tauri::is_dev()),
            ));
            #[cfg(not(target_os = "macos"))]
            report_notification_clicks(app.handle());

            let secret = load_or_create_secret(&app_data_dir);
            let token = load_or_create_token(&app_data_dir);
            adopt_installer_choices(app.handle(), &app_data_dir, &log_path);
            if let Some(line) = login_item::move_former_entry(app.handle()) {
                append_log(&log_path, &line);
            }
            let preferred_port = configured_port(app.handle());
            let port = pick_port(preferred_port);
            if port != preferred_port {
                append_log(&log_path, &format!("port {preferred_port} is in use, listening on {port}"));
            }

            // The dashboard's IPC grants, for this sidecar's exact origin only.
            app.handle().add_capability(remote_capability(port))?;

            app.manage(DataDir(data_dir.clone()));
            app.manage(mcp_clients::ServerInfo { port, token: token.clone() });
            app.manage(NotificationChoicesState(Mutex::new(kept_notification_choices(app.handle()))));

            // Rewrite this app's own `piwi-desktop` entry in a client config
            // when it is the bridge entry whose command names this app and no
            // longer exists, or exactly the older URL-and-token shape; any other
            // entry is left as is. Nothing is written from a dev build or a
            // place that does not last (a disk image, a translocated copy).
            mcp_clients::heal_configured_clients(app.handle());

            // --- publish connection details for the Playwright reporter ---
            match app.path().home_dir().map_err(|e| e.to_string()).and_then(|home| {
                write_discovery_file(&home, port, &token, &runner::read_links(app.handle())).map_err(|e| e.to_string())
            }) {
                Ok(path) => {
                    append_log(&log_path, &format!("reporter discovery file: {}", path.display()));
                    app.manage(DiscoveryFile(path));
                    app.manage(DiscoveryHub::default());
                }
                // Not fatal: the reporter can still be pointed here by hand with
                // the URL and token shown in Settings.
                Err(e) => append_log(&log_path, &format!("failed to write reporter discovery file: {e}")),
            }

            // --- run-in-background flag (persisted across launches) ---
            app.manage(RunInBackground::from_saved(app.handle(), false));

            // Flipped on a deliberate quit so the server supervisor tells an
            // intentional shutdown apart from a crash worth restarting.
            let shutting_down = Arc::new(AtomicBool::new(false));
            app.manage(ShuttingDown(shutting_down.clone()));
            if let Err(e) = watch_local_runs(app.handle().clone(), shutting_down.clone(), log_path.clone()) {
                append_log(&log_path, &format!("could not start the local runs watcher: {e}"));
            }

            // --- resolve the bundled server entry (shipped unpacked via resources) ---
            // Tauri may place the resource at <res>/resources/app-server (preserving
            // the config-relative path) or <res>/app-server — accept either.
            let resource_dir = app.path().resource_dir()?;
            let candidates = [
                resource_dir
                    .join("resources")
                    .join("app-server")
                    .join(".output")
                    .join("server")
                    .join("index.mjs"),
                resource_dir
                    .join("app-server")
                    .join(".output")
                    .join("server")
                    .join("index.mjs"),
            ];
            let server_entry = candidates
                .iter()
                .find(|p| p.exists())
                .cloned()
                .unwrap_or_else(|| candidates[0].clone());
            append_log(
                &log_path,
                &format!(
                    "server entry: {} (exists: {}), port: {}",
                    server_entry.display(),
                    server_entry.exists(),
                    port
                ),
            );

            // --- spawn and supervise the Node sidecar running the Nitro server ---
            // A spawn failure is logged and surfaces as a readiness timeout (the
            // splash shows an error) instead of a silent panic. Once running, the
            // supervisor restarts the server if it exits unexpectedly (e.g. an OOM
            // crash) so the window is never left pointed at a dead port.
            let retention_days = configured_retention_days(app.handle());
            app.manage(RetentionAtStart(retention_days.or_else(|| {
                parse_retention_env(std::env::var("PIWI_RETENTION_DAYS").ok().as_deref())
            })));
            let server_config = ServerConfig {
                server_entry: server_entry.clone(),
                db_path: db_path.clone(),
                storage_dir: storage_dir.clone(),
                secret,
                token: token.clone(),
                port,
                retention_days,
                log_path: log_path.clone(),
                compile_cache_dir: app.path().app_cache_dir().ok().and_then(|dir| {
                    prepare_compile_cache(
                        &dir.join("node-compile-cache"),
                        &app.package_info().version.to_string(),
                    )
                }),
            };
            if let Some(initial) = spawn_server_process(app.handle(), &server_config) {
                let respawn_config = server_config;
                let supervised_log = respawn_config.log_path.clone();
                supervise_server(
                    app.handle().clone(),
                    supervised_log,
                    move |app| spawn_server_process(app, &respawn_config),
                    initial,
                    shutting_down.clone(),
                    session::ServerSession {
                        port,
                        token: token.clone(),
                        texts: session::SplashTexts {
                            restarting: SPLASH_RESTARTING,
                            slow: SPLASH_SLOW,
                            stopped: SPLASH_STOPPED,
                        },
                        pace: &PROOF_PACE,
                    },
                );
            } else {
                give_up_server(app.handle());
            }

            // --- when the server is ready, navigate the window to it ---
            // The wait goes on past READY_TIMEOUT_SECS, which only changes what the
            // splash says, and ends when the supervisor gives up or the app quits.
            let nav_handle = app.handle().clone();
            let ready_log = log_path.clone();
            let quitting = shutting_down.clone();
            std::thread::spawn(move || {
                let proved = session::await_first_proof(
                    port,
                    &token,
                    &PROOF_PACE,
                    || session::generation_of(&nav_handle),
                    || {
                        if let Some(session) = nav_handle.try_state::<session::Session>() {
                            session.mark_opened();
                        }
                    },
                    || nav_handle.state::<ServerGaveUp>().0.load(Ordering::SeqCst) || quitting.load(Ordering::SeqCst),
                    || {
                        append_log(&ready_log, "server not ready yet, still waiting");
                        show_splash_status(&nav_handle, SPLASH_SLOW, true);
                    },
                );
                let ready = proved.is_some();
                append_log(&ready_log, if ready { "server ready" } else { "server never became ready" });
                // Startup has settled: look for an update and announce one
                // (a no-op when the build cannot update or the user opted out).
                tauri::async_runtime::spawn(updates::notify_if_update_available(nav_handle.clone()));
                if !ready {
                    if !quitting.load(Ordering::SeqCst) {
                        show_splash_status(&nav_handle, SPLASH_STOPPED, true);
                    }
                    return;
                }
                // The server's notifications show from now on, page or no page.
                follow_notifications(nav_handle.clone(), port, token.clone(), quitting.clone());
                // A `piwi://` link that launched the app, or came while it started, opens its page.
                let page = nav_handle.try_state::<LinkedPage>().and_then(|linked| linked.take_waiting());
                let holds = session::proof_holds(&nav_handle, proved.unwrap_or_default(), quitting.clone());
                // The session code is asked over a connection that proved the token; no code, no session. A few
                // tries while the proof holds, then the stopped splash.
                let server = session::ServerSession {
                    port,
                    token: token.clone(),
                    texts: session::SplashTexts {
                        restarting: SPLASH_RESTARTING,
                        slow: SPLASH_SLOW,
                        stopped: SPLASH_STOPPED,
                    },
                    pace: &PROOF_PACE,
                };
                if let Err(error) = session::open_first_session(&nav_handle, &server, page.as_deref(), holds) {
                    append_log(&ready_log, &format!("no session code: {error}"));
                }
            });

            // --- tray ---
            // In the sections of Piwi's menu, as Piwi Runner's tray: the run control (Show the stopped test, the
            // Stop items under Open, `refresh_tray_stop`, `refresh_tray_runs`), the app, Agents and Connection, then
            // the app's own options, Check for updates, its files and Quit.
            let open_i = tray_item(app, "open", &format!("Open {APP_NAME}"), MenuIcon::App)?;
            let agents_i = tray_item(app, TRAY_AGENTS_ID, "MCP server…", MenuIcon::Agents)?;
            let connection_i = tray_item(app, TRAY_CONNECTION_ID, "Desktop app settings…", MenuIcon::Connection)?;
            let folder_i = tray_item(app, "open_folder", "Open data folder", MenuIcon::Folder)?;
            let logs_i = tray_item(app, "show_logs", "Show logs", MenuIcon::Logs)?;
            let update_i = tray_item(app, "check_update", "Check for updates…", MenuIcon::Update)?;
            let (bg_i, login_i) = background_menu_items(app)?;
            let quit_i = tray_item(app, "quit", &format!("Quit {APP_NAME}"), MenuIcon::Quit)?;

            let mut menu = MenuBuilder::new(app)
                .item(&open_i)
                .item(&agents_i)
                .item(&connection_i)
                .separator()
                .item(&bg_i)
                .item(&login_i)
                .separator();
            if app.state::<updates::UpdaterSupport>().0 {
                menu = menu.item(&update_i);
            }
            let menu = menu.item(&folder_i).item(&logs_i).separator().item(&quit_i).build()?;
            app.manage(TrayMenu(menu.clone()));
            app.manage(TrayRunItems::default());

            let _tray = TrayIconBuilder::with_id("main")
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip(TRAY_TOOLTIP_IDLE)
                .menu(&menu)
                // Left-click opens the window; right-click shows the menu.
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        if let Some(w) = tray.app_handle().get_webview_window("main") {
                            bring_to_front(&w);
                        }
                    }
                })
                .on_menu_event(move |app, event| match event.id().as_ref() {
                    "open" => {
                        if let Some(w) = app.get_webview_window("main") {
                            bring_to_front(&w);
                        }
                    }
                    "show_logs" => reveal_log(app),
                    TRAY_AGENTS_ID => open_page(app, "/settings/mcp"),
                    TRAY_CONNECTION_ID => open_page(app, "/settings/desktop"),
                    "check_update" => updates::check_from_tray(app, refresh_tray_tooltip),
                    "open_folder" => {
                        let dir = app.state::<DataDir>().0.clone();
                        let _ = app
                            .opener()
                            .open_path(dir.to_string_lossy().to_string(), None::<&str>);
                    }
                    TRAY_RUN_BG_ID => toggle_run_in_background(app),
                    TRAY_START_ON_LOGIN_ID => toggle_start_on_login(app),
                    "quit" => quit_after_confirming(app, DESKTOP_APP_NAME),
                    TRAY_SHOW_STOP_ID => {
                        if let Some(w) = app.get_webview_window("main") {
                            bring_to_front(&w);
                        }
                        let _ = app.emit_to("main", TRAY_SHOW_STOP_EVENT, ());
                    }
                    id if tray_stop_run_id(id).is_some() => {
                        if let Some(run_id) = tray_stop_run_id(id) {
                            let _ = app.emit_to("main", TRAY_STOP_RUN_EVENT, run_id);
                        }
                    }
                    _ => {}
                })
                .build(app)?;

            // macOS: the app menu, with Piwi's own items (`app_menu`).
            #[cfg(target_os = "macos")]
            {
                app.set_menu(app_menu(app.handle())?)?;
                app.on_menu_event(|app, event| {
                    if let Some(action) = app_menu_action(event.id().as_ref()) {
                        run_app_menu_action(app, DESKTOP_APP_NAME, action);
                    }
                });
            }

            // Window size and place: the window-state plugin restored them as the
            // window was created. With nothing saved yet, the window opens
            // maximized (see `WINDOW_MAXIMIZED_KEY`).
            let start_maximized = saved_main_window_state(app.handle()).is_null()
                && app
                    .store(STORE_FILE)
                    .ok()
                    .and_then(|s| s.get(WINDOW_MAXIMIZED_KEY))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
            if start_maximized {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.maximize();
                }
            }

            #[cfg(target_os = "linux")]
            if launched_hidden {
                await_first_show(app.handle(), start_maximized);
            }

            // Debug mode: open the webview inspector so front-end runtime errors
            // are visible in a shipped, console-less build. Compiled in via the
            // `devtools` cargo feature; dormant unless this launch asked for it.
            if debug_mode {
                append_log(&log_path, "debug mode enabled (--devtools/PIWI_DEBUG): opening devtools");
                if let Some(w) = app.get_webview_window("main") {
                    w.open_devtools();
                }
            }

            // Links into the app: the one that launched it (Windows and Linux
            // pass it as the argument), then each one that comes while it runs.
            // On Linux the shell registers the scheme itself, in the user's
            // applications folder: the installed menu entry passes the app no
            // URL (its `Exec` has no `%u`), and an AppImage installs none.
            // Off the main thread: it runs `xdg-mime` and `update-desktop-database`.
            #[cfg(target_os = "linux")]
            {
                let handle = app.handle().clone();
                let log = log_path.clone();
                std::thread::spawn(move || {
                    if let Err(e) = handle.deep_link().register_all() {
                        append_log(&log, &format!("could not register {LINK_SCHEME}:// links: {e}"));
                    }
                });
            }
            if let Ok(Some(urls)) = app.deep_link().get_current() {
                open_links(app.handle(), &urls);
            }
            let link_handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| open_links(&link_handle, &event.urls()));

            // Archives passed on the very first launch ("Open with" while the
            // app was closed) — queued now, drained once the dashboard boots.
            let launch_cwd = std::env::current_dir().ok();
            queue_open_files(
                app.handle(),
                collect_open_args(args.iter().skip(1).map(String::as_str), launch_cwd.as_deref()),
            );

            // e2e builds: grant the Playwright plugin's result-callback command to
            // the loopback (remote) origin the dashboard runs at, so the driven
            // page can post results back. Added at runtime so the permission only
            // exists in test builds — the shipped ACL never references it.
            #[cfg(feature = "e2e-testing")]
            {
                let _ = app.handle().add_capability(E2E_PLAYWRIGHT_CAPABILITY);
            }

            // Windows: add the Stop/Open buttons to the main window's taskbar
            // thumbnail toolbar (no-op on other platforms).
            #[cfg(windows)]
            if let Some(main) = app.get_webview_window("main") {
                taskbar_win::install(&main);
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            // Seen: end the attention a failed run asked for (`desktop_set_run_progress`),
            // which Linux's urgency hint keeps until it is withdrawn,
            // and the unread notifications.
            if let WindowEvent::Focused(true) = event {
                if window.label() == "main" {
                    let _ = window.request_user_attention(None);
                    clear_unread(window.app_handle());
                }
            }
            // The output windows close with the dashboard window, and the
            // dashboard hears when one is gone.
            if let WindowEvent::Destroyed = event {
                if window.label() == "main" {
                    close_output_windows(window.app_handle(), None);
                } else if output_window_name(window.label()).is_some() {
                    let _ = window
                        .app_handle()
                        .emit(OUTPUT_WINDOW_CLOSED_EVENT, window.label());
                }
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                // The dashboard window is the one whose close ends the app.
                if window.label() != "main" {
                    return;
                }
                // Hide to tray and keep the server running.
                if hide_to_tray(window) {
                    api.prevent_close();
                    return;
                }
                if hold_close_for_local_runs(window, DESKTOP_APP_NAME) {
                    api.prevent_close();
                }
            }
        })
        .build(context)
        .expect("error while building the Piwi Desktop app")
        .run(|app_handle, event| match event {
            RunEvent::ExitRequested { .. } => shut_down(app_handle, None),
            // Some ways out end the app with `Exit` alone: the Dock's Quit on
            // macOS, and logging out or shutting down. `shut_down` is
            // idempotent, so the paths that also sent `ExitRequested` lose nothing.
            RunEvent::Exit => shut_down(app_handle, None),
            // macOS: a click on the Dock icon brings back the dashboard window
            // Run in background hid, or minimized, whatever other window shows:
            // AppKit itself does nothing while any window is visible.
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => {
                if let Some(w) = app_handle.get_webview_window("main") {
                    if !w.is_visible().unwrap_or(true) || w.is_minimized().unwrap_or(false) {
                        bring_to_front(&w);
                    }
                }
            }
            // macOS delivers file-association opens as an event, not argv.
            #[cfg(target_os = "macos")]
            RunEvent::Opened { urls } => {
                let paths: Vec<String> = urls
                    .iter()
                    .filter_map(|u| u.to_file_path().ok())
                    .map(|p| p.to_string_lossy().to_string())
                    .filter(|p| is_opened_file(p))
                    .collect();
                queue_open_files(app_handle, paths);
                if let Some(w) = app_handle.get_webview_window("main") {
                    bring_to_front(&w);
                }
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::{
        create_main_window_hidden, main_window_state, with_main_window_state,
        crash_decision, CrashDecision,
        clamp_log_line, collect_open_args, compose_tooltip, debug_mode_requested, discovery_body, discovery_hub_fields,
        download_file_name, is_lane_page_id, is_run_ref, page_window_size,
        connect_proving_token, connection_is_open, decode_hex, head_has_connection_close, health_ok, response_body_len, health_response_proves, proof_matches, proof_of, ide_launcher_args, is_known_launcher,
        is_output_window_name, is_sidecar_url, is_truthy_flag, main_window_may_navigate,
        output_window_name, port_refusal, prepare_compile_cache, progress_bar_status, read_installer_port,
        remote_capability, remove_other_versions, render_status_dot, request_target, rotate_log_if_full,
        app_menu_action, awake_change, run_newly_failed, tray_run_entries, tray_show_stop_text, tray_stop_run_id,
        window_state_key, TRAY_SHOW_STOP_ID,
        AppMenuAction, AwakeChange,
        DOCS_URL, NEW_ISSUE_URL,
        args_to_act_on, bootstrap_url, link_page, LinkedPage,
        notification_wanted, read_event_stream, NotificationChoices, ServerNotification,
        parse_retention_env, rotated_log_path, splash_status_script, stream_download, valid_retention_days,
        status_dot_color, valid_port, write_new_download, BAD_PORTS, DEFAULT_PORT,
        DOT_FAILED, DOT_INTERRUPTED, DOT_PAUSED, DOT_PASSED, DOT_RUNNING,
        INSTALLER_CHOICES_FILE, MIN_PORT, SERVER_PORT_KEY, STORE_FILE,
    };
    use std::fs;
    use tauri::window::ProgressBarStatus;

    fn server_notification(kind: &str, project_id: Option<u64>, default_on: bool) -> ServerNotification {
        ServerNotification {
            kind: kind.into(),
            project_id,
            title: "Piwi".into(),
            body: "acme-web: 3/120 tests failed".into(),
            path: Some("/test-runs/146".into()),
            default_on,
        }
    }

    #[test]
    fn the_choices_pick_which_server_notifications_show() {
        let choices = NotificationChoices {
            projects: [("3".to_string(), vec!["cluster.new".to_string()]), ("4".to_string(), vec![])].into(),
            muted: vec!["diagnosis.completed".into()],
        };
        // A project's bell picks its events, none at all included.
        assert!(notification_wanted(&choices, &server_notification("cluster.new", Some(3), false)));
        assert!(!notification_wanted(&choices, &server_notification("run.failed", Some(3), true)));
        assert!(!notification_wanted(&choices, &server_notification("run.failed", Some(4), true)));
        // A project nobody chose events for follows the server's defaults.
        assert!(notification_wanted(&choices, &server_notification("run.failed", Some(5), true)));
        assert!(!notification_wanted(&choices, &server_notification("cluster.new", Some(5), false)));
        // An event about no one project shows; a muted one never does.
        assert!(notification_wanted(&choices, &server_notification("report.ready", None, false)));
        assert!(!notification_wanted(&choices, &server_notification("diagnosis.completed", Some(3), false)));
        // With no choices yet, the defaults.
        let none = NotificationChoices::default();
        assert!(notification_wanted(&none, &server_notification("run.failed", Some(3), true)));
        assert!(!notification_wanted(&none, &server_notification("cluster.new", Some(3), false)));
    }

    #[test]
    fn the_choices_keep_only_project_ids() {
        let choices: NotificationChoices = serde_json::from_value(serde_json::json!({
            "projects": { "3": ["run.failed"], "../x": ["run.failed"], "": [] },
        }))
        .unwrap();
        let kept = choices.of_projects();
        assert_eq!(kept.projects.keys().collect::<Vec<_>>(), vec!["3"]);
        assert!(kept.muted.is_empty());
    }

    #[test]
    fn a_server_notification_reads_as_the_server_sends_it() {
        let sent = r#"{"type":"run.failed","projectId":3,"title":"Piwi","body":"acme-web: 3/120 tests failed","path":"/test-runs/146","defaultOn":true}"#;
        assert_eq!(
            serde_json::from_str::<ServerNotification>(sent).unwrap(),
            server_notification("run.failed", Some(3), true)
        );
        let about_no_project = r#"{"type":"report.ready","projectId":null,"title":"Piwi","body":"Your quality report is ready","path":null,"defaultOn":false}"#;
        let read = serde_json::from_str::<ServerNotification>(about_no_project).unwrap();
        assert_eq!((read.project_id, read.path), (None, None));
    }

    #[test]
    fn the_event_stream_yields_each_event_s_data() {
        let stream = ": heartbeat\n\ndata: {\"a\":1}\n\nevent: x\r\ndata:two\r\ndata: lines\r\n\r\n: heartbeat\n\ndata: cut short";
        let mut events = Vec::new();
        read_event_stream(std::io::Cursor::new(stream), |data| events.push(data.to_string())).unwrap();
        assert_eq!(events, vec!["{\"a\":1}", "two\nlines"]);
    }

    #[test]
    fn a_link_opens_the_page_after_open() {
        let page = |url: &str| link_page(&url.parse().unwrap());
        assert_eq!(page("piwi://open/test-runs/146").as_deref(), Some("/test-runs/146"));
        assert_eq!(page("piwi://open/test-runs/146?tab=changes#top").as_deref(), Some("/test-runs/146?tab=changes"));
        assert_eq!(page("piwi://OPEN/settings").as_deref(), Some("/settings"));
        assert_eq!(page("piwi://open").as_deref(), Some("/"));
        assert_eq!(page("piwi://open/").as_deref(), Some("/"));
        // Only `open`, and only this scheme: the dashboard checks the page itself.
        assert_eq!(page("piwi://reproduce/test-runs/146"), None);
        assert_eq!(page("piwi:open/settings"), None);
        assert_eq!(page("https://open/settings"), None);
        assert_eq!(page("file:///tmp/report.zip"), None);
    }

    #[test]
    fn a_connect_link_fills_in_the_instance_and_connects_nothing() {
        let page = |url: &str| link_page(&url.parse().unwrap());
        let filled = |origin: &str| {
            format!("/settings/team-instance?connect={}", origin.replace(':', "%3A").replace('/', "%2F"))
        };
        assert_eq!(
            page("piwi://connect?instance=https://piwi.acme.com").as_deref(),
            Some(filled("https://piwi.acme.com").as_str())
        );
        assert_eq!(
            page("piwi://CONNECT/?instance=https%3A%2F%2FPiwi.Acme.com%2F").as_deref(),
            Some(filled("https://piwi.acme.com").as_str())
        );
        assert_eq!(
            page("piwi://connect?instance=http://10.0.0.7:7494&other=1").as_deref(),
            Some(filled("http://10.0.0.7:7494").as_str())
        );
        // The default port is dropped, as the origin writes it.
        assert_eq!(
            page("piwi://connect?instance=https://piwi.acme.com:443").as_deref(),
            Some(filled("https://piwi.acme.com").as_str())
        );
        // Without an instance: the page, with nothing filled in.
        assert_eq!(page("piwi://connect").as_deref(), Some("/settings/team-instance"));
        assert_eq!(page("piwi://connect?key=pdk_x").as_deref(), Some("/settings/team-instance"));
        // An instance that is not an origin opens nothing.
        for refused in [
            "piwi://connect?instance=javascript:alert(1)",
            "piwi://connect?instance=file:///etc/passwd",
            "piwi://connect?instance=ftp://piwi.acme.com",
            "piwi://connect?instance=https://dana:secret@piwi.acme.com",
            "piwi://connect?instance=https://dana@piwi.acme.com",
            "piwi://connect?instance=https://piwi.acme.com/settings",
            "piwi://connect?instance=https://piwi.acme.com/?next=/x",
            "piwi://connect?instance=https://piwi.acme.com/%23x",
            "piwi://connect?instance=https://piwi.acme.com%23x",
            "piwi://connect?instance=https://piwi.acme.com%0A",
            "piwi://connect?instance=%20https://piwi.acme.com",
            "piwi://connect?instance=piwi.acme.com",
            "piwi://connect?instance=",
            "piwi://connect?instance=https://a.example&instance=https://b.example",
        ] {
            assert_eq!(page(refused), None, "{refused}");
        }
        // The link itself: no path, port or credentials.
        assert_eq!(page("piwi://connect/settings?instance=https://piwi.acme.com"), None);
        assert_eq!(page("piwi://connect:80?instance=https://piwi.acme.com"), None);
        assert_eq!(page("piwi://dana@connect?instance=https://piwi.acme.com"), None);
        assert_eq!(page("piwi://connect.evil.example?instance=https://piwi.acme.com"), None);
        assert_eq!(page("piwi-runner://connect?instance=https://piwi.acme.com"), None);
    }

    #[test]
    fn a_link_waits_while_the_page_cannot_open_it() {
        let linked = LinkedPage::default();
        let live = || true;
        // Before the dashboard shows: the session bootstrap opens the last one.
        assert!(linked.hold("/settings", live));
        assert!(linked.hold("/test-runs/146", live));
        assert_eq!(linked.take_waiting().as_deref(), Some("/test-runs/146"));
        // While the dashboard page loads: the page takes it once it listens.
        assert!(linked.hold("/settings", live));
        assert_eq!(linked.take_as_page_listens(live).as_deref(), Some("/settings"));
        assert!(!linked.hold("/test-runs/146", live));
        assert_eq!(linked.take_as_page_listens(live), None);
        // The window loads another document: links wait again.
        linked.page_unloads();
        assert!(linked.hold("/test-runs/146", live));
        assert_eq!(linked.take_as_page_listens(live).as_deref(), Some("/test-runs/146"));
    }

    #[test]
    fn a_link_that_comes_after_the_server_exits_waits_for_the_next_page() {
        let linked = LinkedPage::default();
        let (live, ended) = (|| true, || false);
        // The dashboard page listens, then the server exits: the page is dying, so the link waits.
        assert_eq!(linked.take_as_page_listens(live), None);
        assert!(linked.hold("/settings", ended));
        linked.page_unloads();
        assert!(linked.hold("/test-runs/146", ended));
        // A page of the exited server that only now listens takes nothing, and links keep waiting.
        assert_eq!(linked.take_as_page_listens(ended), None);
        assert!(linked.hold("/test-runs/146", ended));
        // The restarted session's page takes the last link, once; the bootstrap has nothing left to open.
        assert_eq!(linked.take_as_page_listens(live).as_deref(), Some("/test-runs/146"));
        assert_eq!(linked.take_waiting(), None);
        assert_eq!(linked.take_as_page_listens(live), None);
        // Once it listens, a link goes to the window again.
        assert!(!linked.hold("/settings", live));
    }

    #[test]
    fn a_link_that_launches_the_app_brings_no_arguments() {
        let args = |list: &[&str]| list.iter().map(|a| a.to_string()).collect::<Vec<_>>();
        // Windows split `"%1"` at a quote the link held: the rest is ignored.
        assert_eq!(
            args_to_act_on(args(&["piwi-desktop", "piwi://open/x", "\\\\host\\share\\a.zip", "--devtools"])),
            args(&["piwi-desktop"])
        );
        assert_eq!(args_to_act_on(args(&["piwi-desktop", "PIWI://open/x", "mcp-stdio"])), args(&["piwi-desktop"]));
        // Any other launch keeps its arguments.
        assert_eq!(
            args_to_act_on(args(&["piwi-desktop", "--hidden", "piwi://open/x"])),
            args(&["piwi-desktop", "--hidden", "piwi://open/x"])
        );
        assert_eq!(args_to_act_on(args(&["piwi-desktop", "report.zip"])), args(&["piwi-desktop", "report.zip"]));
        assert_eq!(args_to_act_on(args(&["piwi-desktop", "pi"])), args(&["piwi-desktop", "pi"]));
        assert_eq!(args_to_act_on(args(&["piwi-desktop"])), args(&["piwi-desktop"]));
    }

    #[test]
    fn the_bootstrap_carries_the_page_to_show() {
        assert_eq!(bootstrap_url(3000, "pds_x", None), "http://127.0.0.1:3000/__piwi/session?code=pds_x");
        assert_eq!(
            bootstrap_url(3000, "pds_x", Some("/test-runs/146?tab=changes&x='")),
            "http://127.0.0.1:3000/__piwi/session?code=pds_x&to=%2Ftest-runs%2F146%3Ftab%3Dchanges%26x%3D%27"
        );
    }

    #[test]
    fn discovery_lists_the_linked_projects_by_id() {
        let mut links = std::collections::HashMap::new();
        let link = |path: &str| crate::runner::LinkRecord { path: path.into(), ..Default::default() };
        links.insert("12".to_string(), link("/work/shop"));
        links.insert("3".to_string(), link("/work/admin"));
        links.insert("not-an-id".to_string(), link("/work/other"));
        assert_eq!(
            discovery_body(3001, "pd_x", &links, None),
            serde_json::json!({
                "url": "http://127.0.0.1:3001",
                "token": "pd_x",
                "pid": std::process::id(),
                "projects": [{ "id": 3, "path": "/work/admin" }, { "id": 12, "path": "/work/shop" }],
            })
        );
    }

    const HUB_TOKEN: &str = "Ab3_-Ab3_-Ab3_-Ab3_-Ab3_-Ab3_-Ab";

    #[test]
    fn discovery_names_the_server_as_the_hub_of_a_terminals_runs() {
        let answer = serde_json::json!({
            "runChannel": format!("/tmp/piwi-desktop-run-x1/channel.sock#{HUB_TOKEN}"),
            "picks": format!("http://127.0.0.1:3001/api/desktop/runs/picks#{HUB_TOKEN}"),
            "hub": { "url": "ws://127.0.0.1:3001/piwi/hub", "token": "pd_x" },
        });
        let fields = discovery_hub_fields(&answer).unwrap();
        assert_eq!(
            fields,
            serde_json::json!({
                "runChannel": { "path": "/tmp/piwi-desktop-run-x1/channel.sock", "token": HUB_TOKEN },
                "send": { "url": "http://127.0.0.1:3001/api/desktop/runs/picks", "token": HUB_TOKEN },
                "hub": { "url": "ws://127.0.0.1:3001/piwi/hub", "token": "pd_x" },
            })
        );
        let body = discovery_body(3001, "pd_x", &std::collections::HashMap::new(), Some(&fields));
        assert_eq!(body["runChannel"]["token"], HUB_TOKEN);
        assert_eq!(body["send"]["url"], "http://127.0.0.1:3001/api/desktop/runs/picks");
        assert_eq!(body["url"], "http://127.0.0.1:3001");
        // A Windows named pipe is a channel too.
        let pipe = serde_json::json!({ "runChannel": format!(r"\\.\pipe\piwi-run-0a1b#{HUB_TOKEN}") });
        assert_eq!(
            discovery_hub_fields(&pipe).unwrap()["runChannel"]["path"],
            r"\\.\pipe\piwi-run-0a1b"
        );
    }

    #[test]
    fn discovery_names_no_hub_without_a_channel_and_leaves_out_what_is_not_one() {
        assert_eq!(discovery_hub_fields(&serde_json::json!({ "runChannel": null })), None);
        assert_eq!(discovery_hub_fields(&serde_json::json!({ "runChannel": "/tmp/x.sock#short" })), None);
        let answer = serde_json::json!({
            "runChannel": format!("/tmp/x.sock#{HUB_TOKEN}"),
            "picks": format!("http://example.com:3001/picks#{HUB_TOKEN}"),
            "hub": { "url": "ws://example.com/piwi/hub", "token": "pd_x" },
        });
        assert_eq!(
            discovery_hub_fields(&answer),
            Some(serde_json::json!({ "runChannel": { "path": "/tmp/x.sock", "token": HUB_TOKEN } }))
        );
    }

    #[test]
    fn a_chosen_port_is_an_unprivileged_one_browsers_accept() {
        for port in [1024, 3000, 6001, 65535] {
            assert_eq!(valid_port(&serde_json::json!(port)), Some(port as u16));
        }
        for value in [
            serde_json::json!(0),
            serde_json::json!(80),
            serde_json::json!(1023),
            serde_json::json!(6000),
            serde_json::json!(10080),
            serde_json::json!(65536),
            serde_json::json!(-3000),
            serde_json::json!(3000.5),
            serde_json::json!("3000"),
            serde_json::Value::Null,
        ] {
            assert_eq!(valid_port(&value), None, "{value}");
        }
        assert_eq!(port_refusal(80).as_deref(), Some("Choose a port between 1024 and 65535."));
        assert_eq!(port_refusal(6000).as_deref(), Some("Browsers refuse port 6000: choose another."));
        assert_eq!(port_refusal(4100), None);
    }

    #[test]
    fn an_inherited_retention_is_read_as_the_server_reads_it() {
        assert_eq!(parse_retention_env(Some("30")), Some(30));
        assert_eq!(parse_retention_env(Some(" 45.9 ")), Some(45));
        assert_eq!(parse_retention_env(Some("0")), Some(0));
        for value in [None, Some(""), Some("  "), Some("-1"), Some("ninety"), Some("inf")] {
            assert_eq!(parse_retention_env(value), None, "{value:?}");
        }
    }

    #[test]
    fn a_chosen_retention_is_a_whole_number_of_days_up_to_a_century() {
        for days in [0u32, 1, 90, 36_500] {
            assert_eq!(valid_retention_days(&serde_json::json!(days)), Some(days));
        }
        for value in [
            serde_json::json!(36_501),
            serde_json::json!(-1),
            serde_json::json!(30.5),
            serde_json::json!("30"),
            serde_json::Value::Null,
        ] {
            assert_eq!(valid_retention_days(&value), None, "{value}");
        }
    }

    #[test]
    fn the_installer_choices_file_names_the_port() {
        let dir = std::env::temp_dir().join(format!("piwi-installer-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join(INSTALLER_CHOICES_FILE);
        assert_eq!(read_installer_port(&file), None);
        // As the NSIS installer writes it.
        fs::write(&file, "{ \"serverPort\": 4100 }\r\n").unwrap();
        assert_eq!(read_installer_port(&file), Some(4100));
        fs::write(&file, "{ \"serverPort\": 80 }").unwrap();
        assert_eq!(read_installer_port(&file), None);
        fs::write(&file, "{ \"serverPort\": ").unwrap();
        assert_eq!(read_installer_port(&file), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_windows_installer_writes_where_the_shell_reads() {
        let hooks = include_str!("../windows/installer-hooks.nsh");
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let identifier = config["identifier"].as_str().unwrap();
        for expected in [
            format!("!define PIWI_APP_DATA \"$APPDATA\\{identifier}\""),
            format!("!define PIWI_DEFAULT_PORT {DEFAULT_PORT}"),
            format!("!define PIWI_MIN_PORT {MIN_PORT}"),
            "!define PIWI_MAX_PORT 65535".to_string(),
            format!("\\{INSTALLER_CHOICES_FILE}\""),
            format!(
                "!define PIWI_BAD_PORTS \" {} \"",
                BAD_PORTS.map(|port| port.to_string()).join(" ")
            ),
            format!("'{{ \"{SERVER_PORT_KEY}\": $PiwiPort }}"),
            format!(").{SERVER_PORT_KEY};"),
            format!("${{PIWI_APP_DATA}}\\{STORE_FILE}\""),
        ] {
            assert!(hooks.contains(&expected), "installer-hooks.nsh should contain {expected}");
        }
    }

    /// Read one request's head from `stream`, and the body its `Content-Length` announces.
    pub(crate) fn read_request_from(stream: &mut std::net::TcpStream) -> String {
        use std::io::Read;
        let mut request = Vec::new();
        let mut buf = [0u8; 1024];
        loop {
            if let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&request[..end]).to_ascii_lowercase();
                let announced = head
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length:"))
                    .and_then(|v| v.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                if request.len() >= end + 4 + announced {
                    break;
                }
            }
            let n = stream.read(&mut buf).unwrap_or(0);
            if n == 0 {
                break;
            }
            request.extend_from_slice(&buf[..n]);
        }
        String::from_utf8_lossy(&request).to_string()
    }

    /// The proof response of a server that holds `token`, for the challenge in `request`.
    pub(crate) fn proof_response(request: &str, token: &str, port: u16) -> String {
        let challenge = request
            .lines()
            .find_map(|line| line.strip_prefix("x-piwi-desktop-challenge: "))
            .unwrap_or_default();
        health_answer(
            "200 OK",
            &format!("x-piwi-desktop-proof: {}", proof_of(token, port, challenge)),
        )
    }

    /// A server on a free loopback port that holds `token`: it answers the readiness probe with the
    /// proof, then `response` to the request after it, on the same connection. The handle yields
    /// that request.
    pub(crate) fn serve_as_holder_of(
        token: &'static str,
        response: Vec<u8>,
    ) -> (u16, std::thread::JoinHandle<String>) {
        use std::io::Write;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let asked = read_request_from(&mut stream);
            stream.write_all(proof_response(&asked, token, port).as_bytes()).unwrap();
            let request = read_request_from(&mut stream);
            stream.write_all(&response).unwrap();
            request
        });
        (port, handle)
    }

    /// A process that took the port: it answers the readiness probe with a 200 and no proof, and
    /// accepts no other connection. The handle yields the one request it saw.
    pub(crate) fn serve_as_squatter() -> (u16, std::thread::JoinHandle<String>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let read = stream.read(&mut buf).unwrap();
            stream.write_all(health_answer("200 OK", "").as_bytes()).unwrap();
            String::from_utf8_lossy(&buf[..read]).to_string()
        });
        (port, handle)
    }

    #[test]
    fn a_connection_for_the_token_needs_a_server_that_proves_it_holds_it() {
        let (port, squatter) = serve_as_squatter();
        let error = connect_proving_token(port, "pd_x").unwrap_err();
        assert_eq!(error, "the local server is not answering");
        let seen = squatter.join().unwrap();
        assert!(!seen.to_ascii_lowercase().contains("x-piwi-token"), "{seen}");

        let (port, holder) = serve_as_holder_of("pd_x", Vec::new());
        assert!(connect_proving_token(port, "pd_x").is_ok());
        let _ = holder.join();
    }

    /// A server that holds `token` and counts the connections it accepts: it proves itself on the
    /// first and, when `keep_open`, answers the request after the proof on it with `after` (else
    /// ends the connection). The handle yields the connections accepted and the requests seen on
    /// the first.
    fn serve_counting_connections(
        token: &'static str,
        keep_open: bool,
        proof_headers: &'static str,
        after: &'static str,
    ) -> (u16, std::thread::JoinHandle<(usize, Vec<String>)>) {
        use std::io::Write;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let mut accepted = 1;
            let mut seen = Vec::new();
            let (mut first, _) = listener.accept().unwrap();
            let asked = read_request_from(&mut first);
            let mut answer = proof_response(&asked, token, port);
            if !proof_headers.is_empty() {
                answer = answer.replacen("\r\n\r\n", &format!("\r\n{proof_headers}\r\n\r\n"), 1);
            }
            seen.push(asked);
            first.write_all(answer.as_bytes()).unwrap();
            if keep_open {
                seen.push(read_request_from(&mut first));
                first.write_all(after.as_bytes()).unwrap();
            } else {
                drop(first);
            }
            listener.set_nonblocking(true).unwrap();
            let until = std::time::Instant::now() + Duration::from_millis(400);
            while std::time::Instant::now() < until {
                if listener.accept().is_ok() {
                    accepted += 1;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            (accepted, seen)
        });
        (port, handle)
    }

    #[test]
    fn the_proof_and_the_token_request_travel_on_one_connection() {
        use std::io::{Read, Write};
        let (port, server) = serve_counting_connections(
            "pd_x",
            true,
            "",
            "HTTP/1.1 200 OK\r\ncontent-length: 11\r\nconnection: close\r\n\r\n{\"ok\":true}",
        );
        let mut stream = connect_proving_token(port, "pd_x").unwrap();
        stream
            .write_all(b"GET /api/x HTTP/1.0\r\nx-piwi-token: pd_x\r\nConnection: close\r\n\r\n")
            .unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).unwrap();
        assert!(answer.ends_with("{\"ok\":true}"), "{answer}");
        let (accepted, seen) = server.join().unwrap();
        assert_eq!(accepted, 1, "the proof and the token request share a connection");
        assert!(seen[0].starts_with("GET /api/health HTTP/1.1\r\n"), "{seen:?}");
        assert!(!seen[0].to_ascii_lowercase().contains("x-piwi-token"), "{seen:?}");
        assert!(seen[1].contains("x-piwi-token: pd_x"), "{seen:?}");
    }

    #[test]
    fn a_server_that_ends_the_connection_after_the_proof_gets_no_token() {
        use std::io::{Read, Write};
        // A proof that says the connection closes after it is refused.
        let (port, server) = serve_counting_connections("pd_x", true, "connection: close", "");
        let error = connect_proving_token(port, "pd_x");
        assert_eq!(error.unwrap_err(), "the local server is not answering");
        let (accepted, seen) = server.join().unwrap();
        assert_eq!(accepted, 1, "no other connection is opened for the token");
        assert!(!seen.join("").to_ascii_lowercase().contains("x-piwi-token"), "{seen:?}");

        // A server that closes the connection after the proof: the check sees the close once it has arrived,
        // which may be after the check. Each connection is refused or handed over closed: a request sent on it
        // gets no answer, and the token reaches no server. Of `TRIES` such servers, one at least is refused.
        const TRIES: usize = 20;
        let mut refused = false;
        for _ in 0..TRIES {
            let (port, server) = serve_counting_connections("pd_x", false, "", "");
            match connect_proving_token(port, "pd_x") {
                Err(error) => {
                    assert_eq!(error, "the local server is not answering");
                    refused = true;
                }
                Ok(mut stream) => {
                    let _ = stream.write_all(b"GET /api/x HTTP/1.1\r\nx-piwi-token: pd_x\r\n\r\n");
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                    let mut answer = Vec::new();
                    let _ = stream.read_to_end(&mut answer);
                    assert!(answer.is_empty(), "{}", String::from_utf8_lossy(&answer));
                }
            }
            let (accepted, seen) = server.join().unwrap();
            assert_eq!(accepted, 1, "no other connection is opened for the token");
            assert!(!seen.join("").to_ascii_lowercase().contains("x-piwi-token"), "{seen:?}");
            if refused {
                break;
            }
        }
        assert!(refused, "none of {TRIES} servers that closed after the proof was refused");
    }

    #[test]
    fn a_connection_the_peer_closed_is_not_open() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let client = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (peer, _) = listener.accept().unwrap();
        assert!(connection_is_open(&client));
        drop(peer);
        std::thread::sleep(Duration::from_millis(100));
        assert!(!connection_is_open(&client));
    }

    #[test]
    fn a_proof_response_is_read_to_its_framed_end() {
        let sized = "HTTP/1.1 200 OK\r\nContent-Length: 2";
        assert_eq!(response_body_len(sized, b"{}"), Ok(Some(2)));
        assert_eq!(response_body_len(sized, b"{"), Ok(None));
        // Bytes beyond the body are counted out, for the caller to refuse.
        assert_eq!(response_body_len(sized, b"{}extra"), Ok(Some(2)));
        // A body that ends with the connection has no end to read to.
        assert_eq!(response_body_len("HTTP/1.1 200 OK", b"{}"), Err(()));
        assert_eq!(response_body_len("HTTP/1.1 200 OK\r\nContent-Length: x", b""), Err(()));
        let chunked = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked";
        assert_eq!(response_body_len(chunked, b"2\r\n{}\r\n0\r\n\r\n"), Ok(Some(12)));
        assert_eq!(response_body_len(chunked, b"2\r\n{}\r\n0\r\nx: y\r\n\r\n"), Ok(Some(18)));
        assert_eq!(response_body_len(chunked, b"2\r\n{}\r\n"), Ok(None));
        assert_eq!(response_body_len(chunked, b"2\r\n{}\r\n0\r\n"), Ok(None));
        assert_eq!(response_body_len(chunked, b"zz\r\n"), Ok(None));
        assert!(head_has_connection_close("HTTP/1.1 200 OK\r\nConnection: Close"));
        assert!(!head_has_connection_close("HTTP/1.1 200 OK\r\nConnection: keep-alive"));
    }

    fn download_dir(test: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("piwi-download-{test}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_download_streams_the_body_into_a_new_file_with_the_token() {
        let dir = download_dir("ok");
        let body: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
        let mut response =
            format!("HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\nContent-Length: {}\r\n\r\n", body.len())
                .into_bytes();
        response.extend_from_slice(&body);

        let (port, server) = serve_as_holder_of("pd_x", response.clone());
        let saved = stream_download(port, "pd_x", "/api/files/a.zip?x=1", &dir, "trace.zip").unwrap();
        assert_eq!(saved, dir.join("trace.zip"));
        assert_eq!(fs::read(&saved).unwrap(), body);
        let request = server.join().unwrap();
        assert!(request.starts_with("GET /api/files/a.zip?x=1 HTTP/1.0\r\n"), "{request}");
        assert!(request.contains("\r\nx-piwi-token: pd_x\r\n"), "{request}");
        assert!(request.contains("\r\nSec-Fetch-Site: same-origin\r\n"), "{request}");

        // The same name again never replaces the first file.
        let (port, server) = serve_as_holder_of("pd_x", response);
        let again = stream_download(port, "pd_x", "/api/files/a.zip", &dir, "trace.zip").unwrap();
        server.join().unwrap();
        assert_eq!(again, dir.join("trace (1).zip"));
        assert_eq!(fs::read(&saved).unwrap(), body);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_refused_or_cut_download_leaves_no_file() {
        let dir = download_dir("refused");
        let refusal = b"HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\n\r\n{\"message\":\"Trace not found\"}";
        let (port, server) = serve_as_holder_of("pd_x", refusal.to_vec());
        let error = stream_download(port, "pd_x", "/api/files/gone.zip", &dir, "gone.zip").unwrap_err();
        server.join().unwrap();
        assert_eq!(error, "Trace not found");

        let cut = b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nonly ten b".to_vec();
        let (port, server) = serve_as_holder_of("pd_x", cut);
        let error = stream_download(port, "pd_x", "/api/files/cut.zip", &dir, "cut.zip").unwrap_err();
        server.join().unwrap();
        assert!(error.contains("before the whole file"), "{error}");

        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_download_keeps_the_query_and_only_the_file_name() {
        let url = tauri::Url::parse("http://127.0.0.1:3000/api/reports/7/export?format=pdf").unwrap();
        assert_eq!(request_target(&url), "/api/reports/7/export?format=pdf");
        let url = tauri::Url::parse("http://127.0.0.1:3000/api/openapi").unwrap();
        assert_eq!(request_target(&url), "/api/openapi");
        assert_eq!(download_file_name("../../etc/passwd"), "passwd");
        assert_eq!(download_file_name("report.pdf"), "report.pdf");
        assert_eq!(download_file_name(""), "download");
    }

    #[test]
    fn the_app_menu_items_map_to_their_actions() {
        assert_eq!(app_menu_action("app-menu-quit"), Some(AppMenuAction::Quit));
        assert_eq!(app_menu_action("app-menu-settings"), Some(AppMenuAction::OpenPage("/settings")));
        assert_eq!(app_menu_action("app-menu-import"), Some(AppMenuAction::Import));
        assert_eq!(app_menu_action("app-menu-back"), Some(AppMenuAction::History("back")));
        assert_eq!(app_menu_action("app-menu-forward"), Some(AppMenuAction::History("forward")));
        assert_eq!(app_menu_action("app-menu-docs"), Some(AppMenuAction::OpenUrl(DOCS_URL)));
        assert_eq!(app_menu_action("app-menu-issue"), Some(AppMenuAction::OpenUrl(NEW_ISSUE_URL)));
        assert_eq!(app_menu_action("app-menu-logs"), Some(AppMenuAction::ShowLogs));
        // The tray's items are its own handler's.
        for id in ["quit", "show_logs", "open", "run_bg", TRAY_SHOW_STOP_ID] {
            assert_eq!(app_menu_action(id), None, "{id}");
        }
        // Help opens the docs site.
        assert!(DOCS_URL.starts_with("https://piwitests.dev/"));
    }

    #[test]
    fn a_stop_item_shows_its_label_as_written_and_tells_twins_apart() {
        let runs = vec![
            (1, "tests in R&D".to_string()),
            (2, "tests in R&D".to_string()),
            (3, "tests in odd\tname".to_string()),
        ];
        let texts: Vec<String> = tray_run_entries(&runs).into_iter().map(|(_, text)| text).collect();
        assert_eq!(texts, ["Stop tests in R&&D", "Stop tests in R&&D (2)", "Stop tests in odd name"]);
    }

    #[test]
    fn a_page_window_names_a_run_by_its_hub_ref_and_a_page_by_its_id_alone() {
        for ok in ["desktop-7", "terminal-41-1730000000000-unattended", "ed_1"] {
            assert!(is_run_ref(ok), "{ok}");
        }
        let long = "x".repeat(65);
        for bad in ["", "a/b", "a b", "a?worker=1", "x\u{0}", long.as_str()] {
            assert!(!is_run_ref(bad), "{bad}");
        }
        for ok in ["p1", "p42", "p999999999"] {
            assert!(is_lane_page_id(ok), "{ok}");
        }
        for bad in ["", "p", "p0", "p01", "p1000000000", "q1", "p1&lane=2", "p-1", "P1"] {
            assert!(!is_lane_page_id(bad), "{bad}");
        }
    }

    #[test]
    fn a_page_window_takes_the_size_asked_within_its_bounds() {
        assert_eq!(page_window_size(1280, 761), tauri::LogicalSize::new(1280.0, 761.0));
        assert_eq!(page_window_size(10, 10), tauri::LogicalSize::new(320.0, 240.0));
        assert_eq!(page_window_size(99_999, 99_999), tauri::LogicalSize::new(3840.0, 2400.0));
    }

    #[test]
    fn every_glyph_of_the_trays_menus_is_a_png_the_menu_reads() {
        for icon in [
            crate::MenuIcon::App,
            crate::MenuIcon::ShowStop,
            crate::MenuIcon::StopRun,
            crate::MenuIcon::Agents,
            crate::MenuIcon::Connection,
            crate::MenuIcon::Update,
            crate::MenuIcon::Folder,
            crate::MenuIcon::Logs,
            crate::MenuIcon::Quit,
        ] {
            let image = tauri::image::Image::from_bytes(icon.png()).expect("a PNG");
            assert_eq!((image.width(), image.height()), (32, 32));
        }
    }

    #[test]
    fn the_tray_offers_to_show_the_tests_that_wait_while_any_does() {
        assert_eq!(tray_show_stop_text(0), None);
        assert_eq!(tray_show_stop_text(1).as_deref(), Some("Show the stopped test"));
        assert_eq!(tray_show_stop_text(3).as_deref(), Some("Show a stopped test (3 wait)"));
        // Its id is no Stop item's, nor the app menu's.
        assert_eq!(tray_stop_run_id(TRAY_SHOW_STOP_ID), None);
    }

    #[test]
    fn the_tray_lists_a_stop_item_per_running_run() {
        let runs = vec![(3, "tests in shop".to_string()), (12, "the bisect in admin".to_string())];
        assert_eq!(
            tray_run_entries(&runs),
            vec![
                ("stop-run-3".to_string(), "Stop tests in shop".to_string()),
                ("stop-run-12".to_string(), "Stop the bisect in admin".to_string()),
            ]
        );
        assert_eq!(tray_stop_run_id("stop-run-12"), Some(12));
        for id in ["stop-run-", "stop-run-x", "quit", "run_bg", "app-menu-quit"] {
            assert_eq!(tray_stop_run_id(id), None, "{id}");
        }
    }

    #[test]
    fn the_machine_stays_awake_while_a_run_goes() {
        // A run starts: take the assertion.
        assert_eq!(awake_change(true, false, false), AwakeChange::Take);
        // Held, or refused once already: nothing more until the runs end.
        assert_eq!(awake_change(true, true, true), AwakeChange::Nothing);
        assert_eq!(awake_change(true, false, true), AwakeChange::Nothing);
        // The runs ended: release it, and nothing to do while idle.
        assert_eq!(awake_change(false, true, true), AwakeChange::Release);
        assert_eq!(awake_change(false, false, false), AwakeChange::Nothing);
    }

    #[test]
    fn a_failed_end_asks_for_attention_once() {
        // The "Run failed" flash once the last run ended.
        assert!(run_newly_failed(false, "error", false));
        // The dashboard repeats a state while it shows it: no second request.
        assert!(!run_newly_failed(true, "error", false));
        // A run still going with a failed attempt, a flaky one's included: no request.
        assert!(!run_newly_failed(false, "error", true));
        for state in ["normal", "indeterminate", "paused", "none"] {
            assert!(!run_newly_failed(false, state, false), "{state}");
        }
    }

    #[test]
    fn a_launch_to_the_tray_creates_the_main_window_hidden() {
        for (app, conf) in [
            ("Piwi Desktop", include_str!("../tauri.conf.json")),
            ("Piwi Runner", include_str!("../runner.conf.json")),
        ] {
            let mut config: tauri::Config = serde_json::from_str(conf).unwrap();
            let main_visible = |config: &tauri::Config| {
                let windows = &config.app.windows;
                windows.iter().find(|w| w.label == "main").map(|w| w.visible)
            };
            assert_eq!(main_visible(&config), Some(true), "{app}: any other launch shows it");
            create_main_window_hidden(&mut config);
            assert_eq!(main_visible(&config), Some(false), "{app}");
        }
    }

    #[test]
    fn the_saved_state_of_a_main_window_yet_to_show_is_kept() {
        let before = r#"{"main":{"width":900,"maximized":true},"aux":{"width":500}}"#;
        let on_quit = r#"{"main":{"width":1280,"maximized":false},"aux":{"width":700}}"#;
        let kept = with_main_window_state(on_quit, main_window_state(before)).unwrap();
        assert_eq!(main_window_state(&kept), serde_json::json!({ "width": 900, "maximized": true }));
        assert!(kept.contains("700"), "the other windows' states are the new ones: {kept}");

        // With nothing saved of it before, nothing is, so the next launch opens it as a first one does.
        for nothing in ["{}", "", "not JSON", "[]", r#"{"aux":{"width":500}}"#] {
            assert!(main_window_state(nothing).is_null(), "{nothing:?}");
        }
        let none = with_main_window_state(on_quit, main_window_state("{}")).unwrap();
        assert!(main_window_state(&none).is_null(), "{none}");
        assert!(none.contains("700"), "{none}");
    }

    #[test]
    fn run_time_windows_share_a_saved_state_by_kind() {
        assert_eq!(window_state_key("main"), "main");
        assert_eq!(window_state_key("aux-0"), "aux");
        assert_eq!(window_state_key("aux-17"), "aux");
        assert_eq!(window_state_key("page-desktop-41-0"), "page");
        assert_eq!(window_state_key("page-terminal-12-1700000000000-unattended-3-p2"), "page");
        assert_eq!(window_state_key("output-run-12_3"), "output");
        // Not a run output window's label: kept as it is.
        assert_eq!(window_state_key("output-"), "output-");
    }

    #[test]
    fn rotated_logs_are_numbered_before_the_extension() {
        use std::path::{Path, PathBuf};
        assert_eq!(
            rotated_log_path(Path::new("/data/logs/server.log"), 1),
            PathBuf::from("/data/logs/server.1.log")
        );
        assert_eq!(rotated_log_path(Path::new("/data/logs/server"), 2), PathBuf::from("/data/logs/server.2"));
    }

    #[test]
    fn a_full_log_rotates_keeping_the_newest_rotated_files() {
        let dir = std::env::temp_dir().join(format!("piwi-log-rotation-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let log = dir.join("server.log");
        let read = |n: u32| fs::read_to_string(rotated_log_path(&log, n)).ok();

        // Below the limit: nothing moves.
        fs::write(&log, "tiny").unwrap();
        rotate_log_if_full(&log, 100, 2);
        assert!(log.exists());
        assert_eq!(read(1), None);

        // Each full log becomes server.1.log, the previous one moves up, the oldest goes.
        for text in ["first", "second", "third"] {
            fs::write(&log, text).unwrap();
            rotate_log_if_full(&log, 5, 2);
            assert!(!log.exists(), "{text} should have rotated");
        }
        assert_eq!(read(1).as_deref(), Some("third"));
        assert_eq!(read(2).as_deref(), Some("second"));
        assert_eq!(read(3), None);

        // Keeping none never deletes the log itself.
        fs::write(&log, "kept").unwrap();
        rotate_log_if_full(&log, 1, 0);
        assert!(log.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tooltip_composes_run_progress_unread_and_idle() {
        // Idle: nothing to say.
        assert_eq!(compose_tooltip(0, None, None), "Piwi Desktop (click to open)");
        // Unread only, no run in flight.
        assert_eq!(compose_tooltip(2, None, None), "Piwi Desktop — 2 unread");
        assert_eq!(
            compose_tooltip(2, Some("acme-web: failure"), None),
            "Piwi Desktop — 2 unread — acme-web: failure"
        );
        // A run in flight leads and its label is what shows.
        assert_eq!(
            compose_tooltip(0, None, Some("Running 7/12…")),
            "Piwi Desktop — Running 7/12…"
        );
        // Both signals: the run leads, the count follows, the notification status
        // line is dropped (the run is the more useful thing to surface).
        assert_eq!(
            compose_tooltip(3, Some("acme-web: failure"), Some("Running 7/12…")),
            "Piwi Desktop — Running 7/12… — 3 unread"
        );
        // Empty strings are treated as absent, not shown as blanks.
        assert_eq!(compose_tooltip(0, Some(""), Some("")), "Piwi Desktop (click to open)");
    }

    #[test]
    fn progress_state_maps_to_a_bar_status_and_none_clears() {
        assert!(matches!(progress_bar_status("normal"), Some(ProgressBarStatus::Normal)));
        assert!(matches!(
            progress_bar_status("indeterminate"),
            Some(ProgressBarStatus::Indeterminate)
        ));
        assert!(matches!(progress_bar_status("paused"), Some(ProgressBarStatus::Paused)));
        assert!(matches!(
            progress_bar_status("interrupted"),
            Some(ProgressBarStatus::Paused)
        ));
        assert!(matches!(progress_bar_status("error"), Some(ProgressBarStatus::Error)));
        // "none" and anything unrecognised clear the bar.
        assert!(progress_bar_status("none").is_none());
        assert!(progress_bar_status("").is_none());
        assert!(progress_bar_status("bogus").is_none());
    }

    #[test]
    fn status_dot_color_maps_states_to_colours() {
        assert_eq!(status_dot_color("error", None, false), Some(DOT_FAILED));
        assert_eq!(
            status_dot_color("paused", None, false),
            Some(DOT_PAUSED)
        );
        assert_eq!(
            status_dot_color("interrupted", Some(1.0), false),
            Some(DOT_INTERRUPTED)
        );
        // Running is blue; the finished-pass flash (normal at 100%) is green.
        assert_eq!(
            status_dot_color("normal", Some(0.5), false),
            Some(DOT_RUNNING)
        );
        assert_eq!(
            status_dot_color("indeterminate", None, false),
            Some(DOT_RUNNING)
        );
        assert_eq!(
            status_dot_color("normal", Some(1.0), false),
            Some(DOT_PASSED)
        );
        // Idle / unknown clears the dot so the app icon shows through.
        assert_eq!(status_dot_color("none", None, false), None);
        assert_eq!(status_dot_color("bogus", Some(1.0), false), None);
    }

    #[test]
    fn a_run_with_failures_shows_a_red_dot_while_it_runs() {
        let red = Some(DOT_FAILED);
        assert_eq!(status_dot_color("normal", Some(0.5), true), red);
        assert_eq!(status_dot_color("indeterminate", None, true), red);
        assert_eq!(status_dot_color("normal", Some(1.0), true), red);
        // Failing never lights up an idle icon or recolours an interrupted run.
        assert_eq!(status_dot_color("none", None, true), None);
        assert_eq!(
            status_dot_color("paused", Some(1.0), true),
            Some(DOT_PAUSED)
        );
    }

    #[test]
    fn status_dot_is_opaque_at_the_centre_and_clear_at_the_corners() {
        let size = 32u32;
        let rgba = render_status_dot((10, 20, 30), size);
        assert_eq!(rgba.len(), (size * size * 4) as usize);
        let px = |x: u32, y: u32| {
            let i = ((y * size + x) * 4) as usize;
            (rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3])
        };
        // Centre: fully opaque, in the requested colour.
        assert_eq!(px(size / 2, size / 2), (10, 20, 30, 255));
        // Corner: fully transparent.
        assert_eq!(px(0, 0).3, 0);
    }

    #[test]
    fn truthy_flag_treats_only_off_words_and_empty_as_false() {
        for on in ["1", "true", "TRUE", "on", "yes", "anything"] {
            assert!(is_truthy_flag(on), "{on} should be truthy");
        }
        for off in ["", "  ", "0", "false", "False", "off", "no"] {
            assert!(!is_truthy_flag(off), "{off:?} should be falsy");
        }
    }

    #[test]
    fn debug_mode_is_requested_by_the_flag_or_a_truthy_env() {
        // The flag, in either spelling.
        assert!(debug_mode_requested(["piwi-desktop", "--devtools"].into_iter(), None));
        assert!(debug_mode_requested(["piwi-desktop", "--debug"].into_iter(), None));
        // A truthy env value, with no flag.
        assert!(debug_mode_requested(["piwi-desktop"].into_iter(), Some("1")));
        // Neither.
        assert!(!debug_mode_requested(["piwi-desktop"].into_iter(), None));
        assert!(!debug_mode_requested(["piwi-desktop", "--hidden"].into_iter(), Some("0")));
    }

    #[test]
    fn log_lines_collapse_newlines_and_cap_length_on_a_char_boundary() {
        assert_eq!(clamp_log_line("a\nb\r\nc"), "a b  c");
        // A multi-byte character straddling the cap must not panic or be split:
        // the result is valid UTF-8 and ends with the ellipsis marker.
        let long = "é".repeat(5000); // 2 bytes each → 10_000 bytes
        let clamped = clamp_log_line(&long);
        assert!(clamped.len() <= 4000 + "…".len());
        assert!(clamped.ends_with('…'));
        // A short line is returned unchanged (aside from newline collapsing).
        assert_eq!(clamp_log_line("short"), "short");
    }

    #[test]
    fn vscode_launcher_args_put_the_position_after_the_path() {
        assert_eq!(
            ide_launcher_args("vscode", "/repo/a.ts", Some(12), Some(3)).unwrap(),
            vec!["--goto".to_string(), "/repo/a.ts:12:3".to_string()]
        );
        // Line only, then no position at all.
        assert_eq!(
            ide_launcher_args("vscode", "/repo/a.ts", Some(9), None).unwrap(),
            vec!["--goto".to_string(), "/repo/a.ts:9".to_string()]
        );
        assert_eq!(
            ide_launcher_args("vscode", "/repo/a.ts", None, None).unwrap(),
            vec!["--goto".to_string(), "/repo/a.ts".to_string()]
        );
    }

    #[test]
    fn jetbrains_launcher_args_put_the_flags_before_the_path() {
        assert_eq!(
            ide_launcher_args("jetbrains", "/repo/a.ts", Some(12), Some(3)).unwrap(),
            vec![
                "--line".to_string(),
                "12".to_string(),
                "--column".to_string(),
                "3".to_string(),
                "/repo/a.ts".to_string()
            ]
        );
        // A column without a line is dropped — the launcher needs the line first.
        assert_eq!(
            ide_launcher_args("jetbrains", "/repo/a.ts", None, Some(3)).unwrap(),
            vec!["/repo/a.ts".to_string()]
        );
    }

    #[test]
    fn unknown_ide_family_is_rejected() {
        assert!(ide_launcher_args("emacs", "/repo/a.ts", None, None).is_err());
    }

    #[test]
    fn only_known_ide_launchers_of_the_family_are_spawned() {
        for (family, ok) in [
            ("vscode", "code"),
            ("vscode", "cursor"),
            ("jetbrains", "rider"),
            ("jetbrains", "idea"),
        ] {
            assert!(is_known_launcher(family, ok), "{family} {ok} should be allowed");
        }
        for (family, bad) in [
            ("jetbrains", "sh"),
            ("jetbrains", "python3"),
            ("vscode", "rm"),
            ("jetbrains", "wscript"),
            ("vscode", "rider"),
            ("jetbrains", "code"),
            ("emacs", "code"),
            ("vscode", "/usr/bin/code"),
            ("vscode", "code;rm -rf /"),
            ("vscode", ""),
        ] {
            assert!(!is_known_launcher(family, bad), "{family} {bad:?} should be rejected");
        }
    }

    #[test]
    fn the_splash_status_script_writes_the_text_as_a_string_literal() {
        let script = splash_status_script("It's \"slow\"</div>\n");
        assert!(script.contains(r#"s.textContent="It's \"slow\"</div>\n";"#), "{script}");
        assert!(script.starts_with("var s=document.getElementById('splash-status');"));
    }

    const PROOF_TOKEN: &str = "pd_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const PROOF_CHALLENGE: &str =
        "abababababababababababababababababababababababababababababababab";
    /// What `desktopTokenProof` of `@piwitests/core/desktop-proof` makes of the two for port 4318.
    const PROOF_4318: &str = "bd60241a0312fff0960cb18ebc24dc439b0f32cb3a1d82bf1a13d65367acf0ad";

    fn health_answer(status: &str, headers: &str) -> String {
        format!("HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: 2\r\n{headers}\r\n\r\n{{}}")
    }

    #[test]
    fn the_readiness_probe_needs_a_200_carrying_the_proof_of_the_token() {
        let proves =
            |response: &str| health_response_proves(response, PROOF_TOKEN, 4318, PROOF_CHALLENGE);
        let ok = health_answer("200 OK", &format!("X-Piwi-Desktop-Proof: {PROOF_4318}"));
        assert!(proves(&ok));
        // Another server on the port: a 200 without a proof, or with one made from another token, port or challenge.
        assert!(!proves(&health_answer("200 OK", "")));
        assert!(!proves(&ok.replace("bd60", "bd61")));
        assert!(!health_response_proves(
            &ok,
            "pd_other",
            4318,
            PROOF_CHALLENGE
        ));
        assert!(!health_response_proves(
            &ok,
            PROOF_TOKEN,
            4319,
            PROOF_CHALLENGE
        ));
        assert!(!health_response_proves(
            &ok,
            PROOF_TOKEN,
            4318,
            &"cd".repeat(32)
        ));
        // The proof in the body, not a header, proves nothing.
        let in_body = format!("HTTP/1.1 200 OK\r\n\r\nx-piwi-desktop-proof: {PROOF_4318}");
        assert!(!proves(&in_body));
        let unavailable = ok.replace(" 200 OK", " 503 Service Unavailable");
        assert!(!proves(&unavailable));
        assert!(!health_response_proves(&ok, "", 4318, PROOF_CHALLENGE));
    }

    #[test]
    fn a_proof_that_is_not_hex_is_refused() {
        assert!(!proof_matches(PROOF_TOKEN, 4318, PROOF_CHALLENGE, ""));
        assert!(!proof_matches(PROOF_TOKEN, 4318, PROOF_CHALLENGE, "xyz"));
        assert!(!proof_matches(
            PROOF_TOKEN,
            4318,
            PROOF_CHALLENGE,
            &PROOF_4318[1..]
        ));
        assert!(!proof_matches(PROOF_TOKEN, 4318, PROOF_CHALLENGE, "é"));
        // A sign or a prefix is not a digit.
        for signed in ["+f", "-1", "0x", " f", "f "] {
            assert_eq!(decode_hex(signed), None, "{signed:?}");
        }
        assert_eq!(decode_hex("0aFf"), Some(vec![0x0a, 0xff]));
        assert_eq!(decode_hex(""), Some(vec![]));
        assert_eq!(decode_hex("abc"), None);
        assert!(proof_matches(
            PROOF_TOKEN,
            4318,
            PROOF_CHALLENGE,
            PROOF_4318
        ));
        assert!(proof_matches(
            PROOF_TOKEN,
            4318,
            PROOF_CHALLENGE,
            &PROOF_4318.to_uppercase()
        ));
    }

    #[test]
    fn a_server_that_replays_an_earlier_answer_is_refused() {
        use std::io::{Read, Write};
        // The squatter records the proof of the first challenge it sees and answers every probe with it.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let token = PROOF_TOKEN;
        let honest = std::thread::spawn(move || {
            let (mut first, _) = listener.accept().unwrap();
            let mut buffer = [0u8; 2048];
            let read = first.read(&mut buffer).unwrap();
            let request = String::from_utf8_lossy(&buffer[..read]).to_string();
            let challenge = request
                .lines()
                .find_map(|line| line.strip_prefix("x-piwi-desktop-challenge: "))
                .unwrap()
                .to_string();
            use hmac::Mac;
            let mut mac = hmac::Hmac::<sha2::Sha256>::new_from_slice(token.as_bytes()).unwrap();
            mac.update(format!("piwi-desktop-proof:{port}:{challenge}").as_bytes());
            let proof: String = mac
                .finalize()
                .into_bytes()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            let answer = health_answer("200 OK", &format!("x-piwi-desktop-proof: {proof}"));
            first.write_all(answer.as_bytes()).unwrap();
            drop(first);
            // Every later probe gets that same answer.
            for _ in 0..2 {
                let (mut next, _) = listener.accept().unwrap();
                let _ = next.read(&mut buffer);
                next.write_all(answer.as_bytes()).unwrap();
            }
        });
        assert!(
            health_ok(port, token),
            "the first answer is for the first challenge"
        );
        assert!(
            !health_ok(port, token),
            "a recorded answer proves nothing for a new challenge"
        );
        assert!(!health_ok(port, "pd_other"));
        honest.join().unwrap();
    }

    #[test]
    fn a_probe_of_a_port_nobody_listens_on_gives_up_quickly() {
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let started = std::time::Instant::now();
        assert!(!health_ok(port, "abc123"));
        assert!(
            started.elapsed() < std::time::Duration::from_secs(1),
            "{:?}",
            started.elapsed()
        );
    }

    #[test]
    fn the_sidecar_origin_is_matched_exactly() {
        let url = |s: &str| tauri::Url::parse(s).unwrap();
        assert!(is_sidecar_url(&url("http://127.0.0.1:3000/projects/1?x=1"), 3000));
        for bad in [
            "http://127.0.0.1:3001/",
            "http://localhost:3000/",
            "https://127.0.0.1:3000/",
            "http://localhost:@evil.example/",
            "http://127.0.0.1:3000@evil.example/",
            "http://user:pw@127.0.0.1:3000/",
        ] {
            assert!(!is_sidecar_url(&url(bad), 3000), "{bad} should be rejected");
        }
    }

    #[test]
    fn the_dashboard_window_stays_on_the_app_and_its_sidecar() {
        let url = |s: &str| tauri::Url::parse(s).unwrap();
        assert!(main_window_may_navigate(&url("tauri://localhost/index.html"), None, None));
        assert!(main_window_may_navigate(&url("http://tauri.localhost/index.html"), None, None));
        assert!(main_window_may_navigate(
            &url("http://127.0.0.1:3000/__piwi/session"),
            Some(3000),
            None
        ));
        assert!(main_window_may_navigate(&url("about:blank"), Some(3000), None));
        assert!(!main_window_may_navigate(&url("http://127.0.0.1:3000/"), None, None));
        assert!(!main_window_may_navigate(&url("http://127.0.0.1:8080/"), Some(3000), None));
        assert!(!main_window_may_navigate(&url("https://evil.example/"), Some(3000), None));
        assert!(!main_window_may_navigate(&url("file:///etc/passwd"), Some(3000), None));
        // `tauri dev` serves the bundled pages from `devUrl`: that origin only.
        let dev = url("http://localhost:1430");
        assert!(main_window_may_navigate(&url("http://localhost:1430/index.html"), None, Some(&dev)));
        assert!(!main_window_may_navigate(&url("http://localhost:1431/"), None, Some(&dev)));
        assert!(!main_window_may_navigate(&url("http://localhost:1430/"), None, None));
    }

    #[test]
    fn an_output_window_takes_only_a_known_name() {
        assert!(is_output_window_name("piwi-run-output-7"));
        assert!(is_output_window_name(&"a".repeat(64)));
        assert!(!is_output_window_name(&"a".repeat(65)));
        assert!(!is_output_window_name(""));
        assert!(!is_output_window_name("Run_7"));
        assert!(!is_output_window_name("../main"));
        assert!(!is_output_window_name("a/b"));
    }

    #[test]
    fn an_output_window_is_known_by_its_label() {
        assert_eq!(
            output_window_name("output-piwi-run-output-7_3"),
            Some("piwi-run-output-7")
        );
        assert_eq!(output_window_name("output-a-b_12"), Some("a-b"));
        assert_eq!(output_window_name("output-a_"), None);
        assert_eq!(output_window_name("output-a"), None);
        assert_eq!(output_window_name("output-a_b"), None);
        assert_eq!(output_window_name("output-_1"), None);
        assert_eq!(output_window_name("main"), None);
        assert_eq!(output_window_name("aux-1"), None);
    }

    #[test]
    fn the_remote_capability_grants_only_the_sidecar_origin() {
        let capability: serde_json::Value =
            serde_json::from_str(&remote_capability(41234)).unwrap();
        assert_eq!(capability["remote"]["urls"], serde_json::json!(["http://127.0.0.1:41234"]));
        assert_eq!(capability["windows"], serde_json::json!(["main"]));
        assert!(capability["permissions"].as_array().is_some_and(|p| !p.is_empty()));
        // `add_capability` panics on a capability it cannot parse.
        assert!(remote_capability(41234)
            .parse::<tauri::utils::acl::capability::CapabilityFile>()
            .is_ok());
    }

    #[test]
    fn the_compile_cache_keeps_only_the_folder_of_this_version() {
        let root = std::env::temp_dir().join(format!("piwi-compile-cache-{}", std::process::id()));
        fs::create_dir_all(root.join("0.56.0/v24")).unwrap();
        fs::create_dir_all(root.join("0.57.0")).unwrap();
        fs::write(root.join("0.57.0/entry"), b"cached").unwrap();
        remove_other_versions(&root, "0.57.0");
        assert_eq!(fs::read(root.join("0.57.0/entry")).unwrap(), b"cached");
        assert!(!root.join("0.56.0").exists());
        // A first launch creates the folder.
        let fresh = root.join("fresh");
        assert_eq!(
            prepare_compile_cache(&fresh, "1.0.0"),
            Some(fresh.join("1.0.0"))
        );
        assert!(fresh.join("1.0.0").is_dir());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn does_not_overwrite_an_existing_download() {
        let dir = std::env::temp_dir().join(format!("piwi-dl-a-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let p1 = write_new_download(&dir, "report.zip", b"one").unwrap();
        assert_eq!(p1.file_name().unwrap(), "report.zip");
        // A second download of the same name must not overwrite the first.
        let p2 = write_new_download(&dir, "report.zip", b"two").unwrap();
        assert_ne!(p1, p2);
        assert_eq!(p2.file_name().unwrap(), "report (1).zip");
        assert_eq!(fs::read(&p1).unwrap(), b"one"); // original bytes intact
        assert_eq!(fs::read(&p2).unwrap(), b"two");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn disambiguates_extensionless_names() {
        let dir = std::env::temp_dir().join(format!("piwi-dl-b-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let p1 = write_new_download(&dir, "LICENSE", b"a").unwrap();
        let p2 = write_new_download(&dir, "LICENSE", b"b").unwrap();
        assert_eq!(p1.file_name().unwrap(), "LICENSE");
        assert_eq!(p2.file_name().unwrap(), "LICENSE (1)");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn increments_counter_on_repeated_collisions() {
        let dir = std::env::temp_dir().join(format!("piwi-dl-c-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let _ = write_new_download(&dir, "a.txt", b"1").unwrap();
        let _ = write_new_download(&dir, "a.txt", b"2").unwrap();
        let p3 = write_new_download(&dir, "a.txt", b"3").unwrap();
        assert_eq!(p3.file_name().unwrap(), "a (2).txt");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn opens_archives_and_bug_reports_that_exist() {
        let dir = std::env::temp_dir().join(format!("piwi-open-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        for name in ["run.zip", "bug.PIWIBUG", "notes.txt"] {
            fs::write(dir.join(name), b"x").unwrap();
        }
        let args = [
            "--devtools",
            "run.zip",
            "bug.PIWIBUG",
            "notes.txt",
            "missing.piwibug",
        ];
        let opened = collect_open_args(args.into_iter(), Some(dir.as_path()));
        assert_eq!(
            opened,
            [
                dir.join("run.zip").to_string_lossy().to_string(),
                dir.join("bug.PIWIBUG").to_string_lossy().to_string(),
            ]
        );
        let _ = fs::remove_dir_all(&dir);
    }

    /// The supervisor restarts a crashed sidecar with a growing backoff, gives up at the fifth crash inside the
    /// window, and starts counting again once the window has passed.
    #[test]
    fn a_sidecar_that_crashes_again_and_again_is_given_up_on() {
        let age = Duration::from_secs(10);
        let mut seen = Vec::new();
        let mut restarts = 0;
        loop {
            let decision = crash_decision(restarts, age);
            if decision.give_up {
                break;
            }
            seen.push(decision.backoff.as_secs());
            restarts += 1;
        }
        assert_eq!(seen, vec![1, 2, 4, 8, 8]);
        assert_eq!(restarts, 5);

        // The window passed since the first crash: the older crashes no longer count.
        assert_eq!(
            crash_decision(5, Duration::from_secs(61)),
            CrashDecision { new_window: true, give_up: false, backoff: Duration::from_secs(1) }
        );
        assert!(!crash_decision(5, Duration::from_secs(60)).new_window);
        assert!(crash_decision(5, Duration::from_secs(60)).give_up);
        assert!(!crash_decision(4, Duration::from_secs(60)).give_up);
    }
}

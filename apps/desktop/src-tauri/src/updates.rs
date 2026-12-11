// In-app updates via the Tauri updater.
//
// Only release builds made with the signing key support updates: CI applies an
// updater overlay (`tauri.updater.conf.json` for the .msi channel,
// `tauri.updater.nsis.conf.json` for the per-user .exe channel) when the key
// secret is configured, and that config is what compiles the updater plugin
// config into the app. Everything here degrades to `unsupported` when the
// config is absent, so dev builds and unsigned releases keep working with the
// whole update surface hidden.
//
// Flow: `desktop_check_update` asks the endpoint and parks the found update in
// state; `desktop_get_release_notes` reads the notes of every release between
// the installed and the found version from GitHub's releases API (anonymous,
// cached per found version); `desktop_install_update` downloads + installs it, streaming progress
// as `piwi:update-progress` events; the dashboard then calls
// `desktop_restart_app` to relaunch into the new version. On Windows the
// install step never returns: the plugin launches the installer and exits the
// app itself (see `SERVER_STOP_WAIT`). The per-user .exe channel runs its
// installer quietly (`installMode: quiet` in `tauri.updater.nsis.conf.json`):
// no window, then the installer relaunches the app. The .msi channel stays
// passive — a progress bar — since its per-machine install needs the UAC
// prompt a quiet msiexec cannot raise.
//
// At startup `notify_if_update_available` runs the same check once and
// announces a found update with a native notification, unless the user turned
// that off (`desktop_set_update_notification`, stored in the settings file).
//
// Piwi Runner has no settings page: its tray's Check for updates runs the same
// check and asks in native dialogs (`check_from_tray`), then installs and
// restarts. It reads one manifest, `latest-runner.json`, keyed by installer
// (`runner.updater.conf.json`), so each install takes its own kind of package.
// A release's update files are uploaded after the release is listed, Runner's
// last: when the manifest is missing, lacks this platform or names an older
// version while GitHub lists a newer release published within
// `PUBLISHING_WINDOW`, the tray says the newer version is being published.
// Past that window it says what the check found.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use semver::Version;
use serde_json::json;
use tauri::{AppHandle, Emitter as _, Manager as _};
use tauri_plugin_dialog::{DialogExt as _, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_notification::NotificationExt as _;
use tauri_plugin_store::StoreExt as _;
use tauri_plugin_updater::UpdaterExt as _;

use crate::STORE_FILE;

/// Settings key: announce an available update with a notification at startup.
/// Absent means on.
const NOTIFY_ON_STARTUP_KEY: &str = "notifyUpdateOnStartup";

/// How long the Windows install waits for the server sidecar to be gone.
///
/// There the plugin hands over to the installer and leaves through
/// `std::process::exit`, which skips `RunEvent::ExitRequested` and with it the
/// quit cleanup — so the updater's pre-exit hook runs it instead. Left running,
/// the Node sidecar outlives the app with the bundled native modules loaded
/// (sharp's libvips DLLs), and the installer fails on them with "Error opening
/// file for writing". The installer stops a stray sidecar as well
/// (`windows/installer-hooks.nsh`), for updates started by builds without this.
const SERVER_STOP_WAIT: Duration = Duration::from_secs(5);

/// The releases of the repository, newest first, as the releases page lists them.
const RELEASES_API: &str = "https://api.github.com/repos/PiwiTests/piwi/releases";
const RELEASES_PER_PAGE: usize = 100;
/// At most this many pages are read: the notes of the 200 newest releases.
const MAX_RELEASE_PAGES: usize = 2;
const NOTES_TIMEOUT: Duration = Duration::from_secs(15);

/// The name the app goes by in the update notification and dialogs.
const APP: &str = if cfg!(feature = "runner") { "Piwi Runner" } else { crate::APP_NAME };

/// Where the desktop app's startup notification sends the person to install the update; Piwi Runner's is
/// `shell_updateInstallFrom`, in its language.
const DESKTOP_INSTALL_FROM: &str = "Install it from Settings → About → Updates.";

/// The releases page, for what is new in a version the tray offers.
const RELEASES_PAGE: &str = "https://github.com/PiwiTests/piwi/releases";

/// Whether this build carries updater config (set at startup from the
/// compiled Tauri config).
pub struct UpdaterSupport(pub bool);

/// The update found by the last successful check, awaiting installation.
#[derive(Default)]
pub struct PendingUpdate(Mutex<Option<tauri_plugin_updater::Update>>);

/// The version the last check found, and its release notes once read.
#[derive(Default)]
pub struct ReleaseNotesState(Mutex<Option<(Version, Option<ReleaseNotes>)>>);

/// One release between the installed and the offered version.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct ReleaseNote {
    /// `0.67.0`
    version: String,
    /// When it was published (ISO 8601).
    date: Option<String>,
    /// Its release page.
    url: String,
    /// Its notes as Markdown, empty when it has none.
    body: String,
}

#[derive(Clone, serde::Serialize)]
pub struct ReleaseNotes {
    installed: String,
    offered: String,
    /// Newest first.
    releases: Vec<ReleaseNote>,
    /// False when the page limit was reached before the installed version.
    complete: bool,
}

/// A release as the GitHub API lists it, with only the fields read here.
#[derive(serde::Deserialize)]
struct GithubRelease {
    tag_name: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    published_at: Option<String>,
    html_url: String,
    body: Option<String>,
}

/// The version a release is tagged with (`v0.67.0`), none for a draft, a
/// prerelease or another tag.
fn release_version(release: &GithubRelease) -> Option<Version> {
    if release.draft || release.prerelease {
        return None;
    }
    release
        .tag_name
        .strip_prefix('v')
        .and_then(|v| Version::parse(v).ok())
        .filter(|v| v.pre.is_empty())
}

/// The releases of one API page newer than `installed` and up to `offered`
/// (drafts, prereleases and tags that are not `v<semver>` left out), and
/// whether the page ends at the installed version or an older one, so no
/// further page is needed. The API lists releases newest-created first, so a
/// release of an older line published later (a backport) does not end it.
fn select_releases(
    page: &[GithubRelease],
    installed: &Version,
    offered: &Version,
) -> (Vec<ReleaseNote>, bool) {
    let mut selected = Vec::new();
    let mut last = None;
    for release in page {
        let Some(version) = release_version(release) else {
            continue;
        };
        if version > *installed && version <= *offered {
            selected.push(ReleaseNote {
                version: version.to_string(),
                date: release.published_at.clone(),
                url: release.html_url.clone(),
                body: release.body.clone().unwrap_or_default(),
            });
        }
        last = Some(version);
    }
    let reached = last.is_some_and(|v| v <= *installed);
    (selected, reached)
}

/// A client for GitHub's API. reqwest is built with rustls and no crypto
/// provider of its own; this installs ring's, the one the updater uses, unless
/// one is already set.
fn github_client() -> Result<reqwest::Client, String> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder()
        .timeout(NOTES_TIMEOUT)
        .build()
        .map_err(|e| e.to_string())
}

async fn fetch_release_page(
    client: &reqwest::Client,
    page: usize,
) -> Result<Vec<GithubRelease>, String> {
    github_json(
        client,
        &format!("{RELEASES_API}?per_page={RELEASES_PER_PAGE}&page={page}"),
    )
    .await
}

/// The version of the newest release GitHub lists, which can be listed before
/// its update files are uploaded.
/// How long after a release is published its update files may still be on their way.
const PUBLISHING_WINDOW_SECS: i64 = 6 * 60 * 60;

/// The newest release's version, when it was published within `PUBLISHING_WINDOW_SECS`.
async fn newest_release_publishing() -> Result<Option<Version>, String> {
    let release: GithubRelease = github_json(&github_client()?, &format!("{RELEASES_API}/latest")).await?;
    let version =
        release_version(&release).ok_or_else(|| format!("the newest release is tagged {}", release.tag_name))?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64);
    let recent = release
        .published_at
        .as_deref()
        .and_then(github_time_secs)
        .is_some_and(|at| (0..PUBLISHING_WINDOW_SECS).contains(&(now - at)));
    Ok(recent.then_some(version))
}

/// Seconds since the Unix epoch of a GitHub timestamp, `2026-11-05T10:00:00Z`.
fn github_time_secs(at: &str) -> Option<i64> {
    let b = at.as_bytes();
    if b.len() != 20 || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' || b[19] != b'Z'
    {
        return None;
    }
    let num = |from: usize, to: usize| at.get(from..to)?.parse::<i64>().ok();
    let (y, m, d) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    let (hh, mm, ss) = (num(11, 13)?, num(14, 16)?, num(17, 19)?);
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) || hh > 23 || mm > 59 || ss > 60 {
        return None;
    }
    // Days from 1970-01-01 to the civil date (Howard Hinnant's days_from_civil).
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + hh * 3_600 + mm * 60 + ss)
}

async fn github_json<T: serde::de::DeserializeOwned>(
    client: &reqwest::Client,
    url: &str,
) -> Result<T, String> {
    let response = client
        .get(url)
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .header("User-Agent", "piwi-desktop")
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = response.status();
    if status.as_u16() == 403 || status.as_u16() == 429 {
        return Err("GitHub limits anonymous requests; try again later".into());
    }
    if !status.is_success() {
        return Err(format!("GitHub answered {status}"));
    }
    let bytes = response.bytes().await.map_err(|e| e.to_string())?;
    serde_json::from_slice(&bytes).map_err(|e| e.to_string())
}

async fn fetch_release_notes(
    installed: &Version,
    offered: &Version,
) -> Result<ReleaseNotes, String> {
    let client = github_client()?;
    let mut releases = Vec::new();
    let mut complete = false;
    for page in 1..=MAX_RELEASE_PAGES {
        let listed = fetch_release_page(&client, page).await?;
        let (selected, reached) = select_releases(&listed, installed, offered);
        releases.extend(selected);
        if reached || listed.len() < RELEASES_PER_PAGE {
            complete = true;
            break;
        }
    }
    releases.sort_by(|a, b| {
        let key = |r: &ReleaseNote| Version::parse(&r.version).ok();
        key(b).cmp(&key(a))
    });
    Ok(ReleaseNotes {
        installed: installed.to_string(),
        offered: offered.to_string(),
        releases,
        complete,
    })
}

/// The notes of every release after the installed version, up to the one the
/// last check found. Read once per found version, then answered from memory.
#[tauri::command]
pub async fn desktop_get_release_notes(app: AppHandle) -> Result<ReleaseNotes, String> {
    let state = app.state::<ReleaseNotesState>();
    let offered = {
        let held = state.0.lock().unwrap();
        match held.as_ref() {
            Some((_, Some(notes))) => return Ok(notes.clone()),
            Some((offered, None)) if is_supported(&app) => offered.clone(),
            _ => return Err("no update found, run a check first".into()),
        }
    };
    let installed = app.package_info().version.clone();
    match fetch_release_notes(&installed, &offered).await {
        Ok(notes) => {
            if let Some((version, cached)) = state.0.lock().unwrap().as_mut() {
                if *version == offered {
                    cached.replace(notes.clone());
                }
            }
            Ok(notes)
        }
        Err(e) => {
            if let Some(log) = app.try_state::<crate::LogFile>() {
                crate::append_log(&log.0, &format!("reading the release notes failed: {e}"));
            }
            Err(e)
        }
    }
}

/// Remember the version a check found, dropping the notes read for another one.
fn remember_offered(app: &AppHandle, version: &str) {
    let Ok(version) = Version::parse(version) else {
        return;
    };
    let Some(state) = app.try_state::<ReleaseNotesState>() else {
        return;
    };
    let mut held = state.0.lock().unwrap();
    if held.as_ref().map(|(v, _)| v) != Some(&version) {
        held.replace((version, None));
    }
}

fn is_supported(app: &AppHandle) -> bool {
    app.try_state::<UpdaterSupport>().is_some_and(|s| s.0)
}

#[derive(Clone, serde::Serialize)]
pub struct UpdateStatus {
    /// `unsupported` | `uptodate` | `available`
    state: &'static str,
    version: Option<String>,
    date: Option<String>,
}

impl UpdateStatus {
    fn bare(state: &'static str) -> Self {
        Self {
            state,
            version: None,
            date: None,
        }
    }

    fn available(update: &tauri_plugin_updater::Update) -> Self {
        Self {
            state: "available",
            version: Some(update.version.clone()),
            date: update.date.map(|d| d.to_string()),
        }
    }
}

#[derive(serde::Serialize)]
pub struct UpdateSettings {
    /// Whether this build can update itself at all.
    supported: bool,
    notify_on_startup: bool,
    /// The update found by an earlier check (the startup one included) and
    /// not installed yet.
    pending: Option<UpdateStatus>,
}

fn notify_on_startup(app: &AppHandle) -> bool {
    app.store(STORE_FILE)
        .ok()
        .and_then(|s| s.get(NOTIFY_ON_STARTUP_KEY))
        .and_then(|v| v.as_bool())
        .unwrap_or(true)
}

#[tauri::command]
pub fn desktop_get_update_settings(app: AppHandle) -> UpdateSettings {
    let pending = app
        .state::<PendingUpdate>()
        .0
        .lock()
        .unwrap()
        .as_ref()
        .map(UpdateStatus::available);
    UpdateSettings {
        supported: is_supported(&app),
        notify_on_startup: notify_on_startup(&app),
        pending,
    }
}

#[tauri::command]
pub fn desktop_set_update_notification(app: AppHandle, enabled: bool) -> Result<(), String> {
    let store = app.store(STORE_FILE).map_err(|e| e.to_string())?;
    store.set(NOTIFY_ON_STARTUP_KEY, json!(enabled));
    store.save().map_err(|e| e.to_string())
}

/// Check once at startup and show a native notification when an update is
/// available. Silent when the build cannot update, the user turned the
/// notification off, or the check fails (offline, endpoint down) — a failure
/// only goes to the log.
pub async fn notify_if_update_available(app: AppHandle) {
    if !is_supported(&app) || !notify_on_startup(&app) {
        return;
    }
    match check(&app).await {
        Ok(UpdateStatus {
            state: "available",
            version: Some(version),
            ..
        }) => {
            let words = crate::shell_words::shell_words(&app);
            let install_from = if cfg!(feature = "runner") {
                words.say("shell_updateInstallFrom", &[("menu", &words.say("shell_checkUpdates", &[]))])
            } else {
                DESKTOP_INSTALL_FROM.to_string()
            };
            let _ = app
                .notification()
                .builder()
                .title(words.say("shell_updateNotification", &[("app", APP), ("version", &version)]))
                .body(install_from)
                .show();
        }
        Ok(_) => {}
        Err(e) => {
            if let Some(log) = app.try_state::<crate::LogFile>() {
                crate::append_log(&log.0, &format!("startup update check failed: {e}"));
            }
        }
    }
}

#[tauri::command]
pub async fn desktop_check_update(app: AppHandle) -> Result<UpdateStatus, String> {
    check(&app).await
}

async fn check(app: &AppHandle) -> Result<UpdateStatus, String> {
    find_update(app).await.map_err(|e| e.to_string())
}

/// Ask the endpoint for a newer version and park a found one for
/// `desktop_install_update`; with none newer, drop the one parked earlier.
async fn find_update(app: &AppHandle) -> Result<UpdateStatus, tauri_plugin_updater::Error> {
    if !is_supported(app) {
        return Ok(UpdateStatus::bare("unsupported"));
    }

    let hook_app = app.clone();
    let updater = app
        .updater_builder()
        // Setting a hook drops the plugin's default one (`cleanup_before_exit`),
        // so this calls it too.
        .on_before_exit(move || {
            crate::shut_down(&hook_app, Some(SERVER_STOP_WAIT));
            hook_app.cleanup_before_exit();
        })
        .build()?;
    match updater.check().await? {
        Some(update) => {
            let status = UpdateStatus::available(&update);
            remember_offered(app, &update.version);
            app.state::<PendingUpdate>()
                .0
                .lock()
                .unwrap()
                .replace(update);
            Ok(status)
        }
        None => {
            app.state::<PendingUpdate>().0.lock().unwrap().take();
            Ok(UpdateStatus::bare("uptodate"))
        }
    }
}

/// Download and install the update found by the last check. Progress streams
/// as `piwi:update-progress` events; on macOS and Linux the app keeps running
/// until the dashboard asks for the restart, on Windows it quits into the
/// installer.
#[tauri::command]
pub async fn desktop_install_update(app: AppHandle) -> Result<(), String> {
    let update = app
        .state::<PendingUpdate>()
        .0
        .lock()
        .unwrap()
        .take()
        .ok_or("no update pending — run a check first")?;

    let progress_app = app.clone();
    let mut downloaded: u64 = 0;
    update
        .download_and_install(
            move |chunk, total| {
                downloaded += chunk as u64;
                let _ = progress_app.emit(
                    "piwi:update-progress",
                    serde_json::json!({ "downloaded": downloaded, "total": total }),
                );
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())
}

/// Set while the tray's check or install runs, so a second click starts nothing.
#[derive(Default)]
pub struct TrayUpdateBusy(AtomicBool);

impl TrayUpdateBusy {
    /// Whether an update the tray started is being checked or installed: its tooltip says so meanwhile.
    pub(crate) fn is_busy(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// What the tray's Check for updates says once the check answers.
#[derive(Debug, PartialEq)]
enum TrayAnswer {
    /// Nothing newer: the installed version.
    UpToDate(String),
    /// A newer version: the installed one and the offered one.
    Available { installed: String, offered: String },
    /// A build that cannot update itself.
    Unsupported,
    /// A newer release whose update files are not all uploaded yet: its version.
    Publishing(String),
    /// The check failed: the reason.
    Failed(String),
}

/// Whether the check's answer may come from a release whose update files are
/// not uploaded yet: no manifest, none for this platform, or nothing newer.
fn files_may_be_missing(found: &Result<UpdateStatus, tauri_plugin_updater::Error>) -> bool {
    use tauri_plugin_updater::Error;
    match found {
        Ok(status) => status.state == "uptodate",
        Err(Error::ReleaseNotFound | Error::TargetNotFound(_) | Error::TargetsNotFound(_)) => true,
        Err(_) => false,
    }
}

/// What the tray says, from the check's answer and, when its files may be
/// missing, the newest release GitHub lists.
fn tray_answer(
    found: Result<UpdateStatus, String>,
    installed: &str,
    newest: Option<Version>,
) -> TrayAnswer {
    let publishing = newest
        .filter(|newest| Version::parse(installed).is_ok_and(|installed| *newest > installed))
        .map(|newest| TrayAnswer::Publishing(newest.to_string()));
    match found {
        Ok(status) => match (status.state, status.version) {
            ("available", Some(offered)) => TrayAnswer::Available {
                installed: installed.to_string(),
                offered,
            },
            ("unsupported", _) => TrayAnswer::Unsupported,
            _ => publishing.unwrap_or_else(|| TrayAnswer::UpToDate(installed.to_string())),
        },
        Err(error) => publishing.unwrap_or(TrayAnswer::Failed(error)),
    }
}

/// The tray's Check for updates: check, say what was found, and on the
/// person's yes install the update and restart. Progress shows in the tray
/// icon's tooltip; `restore_tooltip` puts the app's own back when the install
/// fails.
pub fn check_from_tray(app: &AppHandle, restore_tooltip: fn(&AppHandle)) {
    let Some(busy) = app.try_state::<TrayUpdateBusy>() else {
        return;
    };
    if busy.0.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let installed = app.package_info().version.to_string();
        let found = find_update(&app).await;
        let newest = if files_may_be_missing(&found) { newest_release_publishing().await.ok().flatten() } else { None };
        let answer = tray_answer(found.map_err(|e| e.to_string()), &installed, newest);
        let done = || app.state::<TrayUpdateBusy>().0.store(false, Ordering::SeqCst);
        let words = crate::shell_words::shell_words(&app);
        match answer {
            TrayAnswer::Failed(error) => {
                done();
                tell(&app, MessageDialogKind::Error, &words.say("shell_updateCheckFailed", &[("error", &error)]));
            }
            TrayAnswer::Publishing(version) => {
                done();
                tell(&app, MessageDialogKind::Info, &words.say("shell_updatePublishing", &[("version", &version)]));
            }
            TrayAnswer::Unsupported => {
                done();
                tell(
                    &app,
                    MessageDialogKind::Info,
                    &words.say("shell_updateUnsupported", &[("app", APP), ("page", RELEASES_PAGE)]),
                );
            }
            TrayAnswer::UpToDate(version) => {
                done();
                tell(
                    &app,
                    MessageDialogKind::Info,
                    &words.say("shell_updateLatest", &[("app", APP), ("version", &version)]),
                );
            }
            TrayAnswer::Available { installed, offered } => {
                let handle = app.clone();
                let available = words.say(
                    "shell_updateAvailable",
                    &[("app", APP), ("installed", &installed), ("offered", &offered)],
                );
                let whats_new = words.say("shell_updateWhatsNew", &[("page", RELEASES_PAGE)]);
                app.dialog()
                    .message(format!("{available}\n\n{whats_new}"))
                    .title(words.say("shell_updateTitle", &[("app", APP)]))
                    .kind(MessageDialogKind::Info)
                    .buttons(MessageDialogButtons::OkCancelCustom(
                        words.say("shell_updateInstall", &[]),
                        words.say("shell_updateNotNow", &[]),
                    ))
                    .show(move |install| {
                        if !install {
                            handle.state::<TrayUpdateBusy>().0.store(false, Ordering::SeqCst);
                            return;
                        }
                        let after = handle.clone();
                        let words = crate::shell_words::shell_words(&handle);
                        crate::ask_stopping_local_runs(
                            &handle,
                            &words.say("shell_updateQuestion", &[("app", APP)]),
                            crate::StopRunsFor::Update,
                            &words.say("shell_updateButton", &[]),
                            move |go| {
                                if go {
                                    tauri::async_runtime::spawn(install_and_restart(after, restore_tooltip));
                                } else {
                                    after.state::<TrayUpdateBusy>().0.store(false, Ordering::SeqCst);
                                }
                            },
                        );
                    });
            }
        }
    });
}

/// Download and install the update the last check found, its progress in the
/// tray's tooltip, then restart. On Windows the install never returns: the
/// plugin hands over to the installer, which starts the app again.
async fn install_and_restart(app: AppHandle, restore_tooltip: fn(&AppHandle)) {
    let tooltip = |text: &str| {
        if let Some(tray) = app.tray_by_id("main") {
            let _ = tray.set_tooltip(Some(text));
        }
    };
    let words = crate::shell_words::shell_words(&app);
    tooltip(&words.say("shell_updateDownloading", &[("app", APP)]));
    let downloading = move |percent: u64| {
        words.say("shell_updateDownloadingPercent", &[("app", APP), ("percent", &percent.to_string())])
    };
    let progress_app = app.clone();
    let mut downloaded: u64 = 0;
    let pending = app.state::<PendingUpdate>().0.lock().unwrap().take();
    let installed = match pending {
        Some(update) => {
            update
                .download_and_install(
                    move |chunk, total| {
                        downloaded += chunk as u64;
                        if let (Some(total), Some(tray)) = (total, progress_app.tray_by_id("main")) {
                            let percent = (downloaded * 100 / total.max(1)).min(100);
                            let _ = tray.set_tooltip(Some(downloading(percent)));
                        }
                    },
                    || {},
                )
                .await
        }
        None => Err(tauri_plugin_updater::Error::ReleaseNotFound),
    };
    match installed {
        Ok(()) => app.restart(),
        Err(error) => {
            restore_tooltip(&app);
            app.state::<TrayUpdateBusy>().0.store(false, Ordering::SeqCst);
            let error = error.to_string();
            let words = crate::shell_words::shell_words(&app);
            tell(&app, MessageDialogKind::Error, &words.say("shell_updateFailed", &[("error", &error)]));
        }
    }
}

/// A native message with an OK button.
fn tell(app: &AppHandle, kind: MessageDialogKind, message: &str) {
    app.dialog().message(message).title(APP).kind(kind).show(|_| {});
}

#[tauri::command]
pub fn desktop_restart_app(app: AppHandle) {
    let handle = app.clone();
    let words = crate::shell_words::shell_words(&app);
    crate::confirm_stopping_local_runs(
        &app,
        &words.say("shell_restartQuestion", &[]),
        crate::StopRunsFor::Restart,
        &words.say("shell_restartButton", &[]),
        move || {
            handle.restart();
        },
    );
}

#[cfg(test)]
mod tests {
    use super::{
        files_may_be_missing, github_time_secs, select_releases, tray_answer, GithubRelease, TrayAnswer, UpdateStatus,
    };

    fn status(state: &'static str, version: Option<&str>) -> UpdateStatus {
        UpdateStatus {
            state,
            version: version.map(str::to_string),
            date: None,
        }
    }

    #[test]
    fn the_tray_says_what_the_check_found() {
        assert_eq!(
            tray_answer(Ok(status("available", Some("0.70.0"))), "0.69.0", None),
            TrayAnswer::Available {
                installed: "0.69.0".into(),
                offered: "0.70.0".into()
            }
        );
        assert_eq!(
            tray_answer(Ok(status("uptodate", None)), "0.69.0", None),
            TrayAnswer::UpToDate("0.69.0".into())
        );
        assert_eq!(
            tray_answer(Ok(status("unsupported", None)), "0.69.0", None),
            TrayAnswer::Unsupported
        );
        assert_eq!(
            tray_answer(Err("offline".into()), "0.69.0", None),
            TrayAnswer::Failed("offline".into())
        );
    }

    #[test]
    fn a_newer_release_without_its_update_files_is_being_published() {
        let newest = |v: &str| Some(Version::parse(v).unwrap());
        // The manifest is missing, or has no entry for this platform.
        assert_eq!(
            tray_answer(Err("no release JSON".into()), "0.69.0", newest("0.70.0")),
            TrayAnswer::Publishing("0.70.0".into())
        );
        // The manifest still names the installed version.
        assert_eq!(
            tray_answer(Ok(status("uptodate", None)), "0.69.0", newest("0.70.0")),
            TrayAnswer::Publishing("0.70.0".into())
        );
        // GitHub lists nothing newer: the check's own answer stands.
        assert_eq!(
            tray_answer(Ok(status("uptodate", None)), "0.70.0", newest("0.70.0")),
            TrayAnswer::UpToDate("0.70.0".into())
        );
        assert_eq!(
            tray_answer(Err("no release JSON".into()), "0.70.0", newest("0.69.0")),
            TrayAnswer::Failed("no release JSON".into())
        );
        // A found update is offered whatever GitHub lists.
        assert_eq!(
            tray_answer(Ok(status("available", Some("0.70.0"))), "0.69.0", newest("0.71.0")),
            TrayAnswer::Available {
                installed: "0.69.0".into(),
                offered: "0.70.0".into()
            }
        );
    }

    #[test]
    fn only_missing_files_send_the_tray_to_the_releases() {
        use tauri_plugin_updater::Error;
        assert!(files_may_be_missing(&Ok(status("uptodate", None))));
        assert!(files_may_be_missing(&Err(Error::ReleaseNotFound)));
        assert!(files_may_be_missing(&Err(Error::TargetNotFound("linux-x86_64".into()))));
        assert!(files_may_be_missing(&Err(Error::TargetsNotFound(vec!["linux-x86_64".into()]))));
        assert!(!files_may_be_missing(&Ok(status("available", Some("0.70.0")))));
        assert!(!files_may_be_missing(&Ok(status("unsupported", None))));
        assert!(!files_may_be_missing(&Err(Error::UnsupportedOs)));
    }

    #[test]
    fn reads_the_time_github_publishes_a_release_at() {
        assert_eq!(github_time_secs("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(github_time_secs("2000-03-01T00:00:00Z"), Some(951_868_800));
        assert_eq!(github_time_secs("2026-11-05T10:00:00Z"), Some(1_793_872_800));
        assert_eq!(github_time_secs("2026-11-05T10:00:00+01:00"), None);
        assert_eq!(github_time_secs("2026-13-05T10:00:00Z"), None);
        assert_eq!(github_time_secs(""), None);
    }
    use semver::Version;

    /// A page of the releases API, reduced to the fields the shell reads.
    fn page(json: &str) -> Vec<GithubRelease> {
        serde_json::from_str(json).unwrap()
    }

    fn release(tag: &str, draft: bool, prerelease: bool) -> String {
        format!(
            r#"{{"tag_name":"{tag}","draft":{draft},"prerelease":{prerelease},"published_at":"2026-11-05T10:00:00Z","html_url":"https://github.com/PiwiTests/piwi/releases/tag/{tag}","body":"notes of {tag}","id":1}}"#
        )
    }

    fn versions(page: &[GithubRelease], installed: &str, offered: &str) -> (Vec<String>, bool) {
        let (selected, reached) = select_releases(
            page,
            &Version::parse(installed).unwrap(),
            &Version::parse(offered).unwrap(),
        );
        (selected.into_iter().map(|r| r.version).collect(), reached)
    }

    #[test]
    fn keeps_the_releases_after_the_installed_version_up_to_the_offered_one() {
        let listed = page(&format!(
            "[{},{},{},{}]",
            release("v0.67.0", false, false),
            release("v0.66.0", false, false),
            release("v0.65.0", false, false),
            release("v0.64.0", false, false),
        ));
        let (selected, reached) = versions(&listed, "0.64.0", "0.67.0");
        assert_eq!(selected, ["0.67.0", "0.66.0", "0.65.0"]);
        assert!(reached);
        let first =
            &select_releases(&listed, &Version::new(0, 66, 0), &Version::new(0, 67, 0)).0[0];
        assert_eq!(first.body, "notes of v0.67.0");
        assert_eq!(
            first.url,
            "https://github.com/PiwiTests/piwi/releases/tag/v0.67.0"
        );
        assert_eq!(first.date.as_deref(), Some("2026-11-05T10:00:00Z"));
    }

    #[test]
    fn leaves_out_drafts_prereleases_and_other_tags() {
        let listed = page(&format!(
            "[{},{},{},{},{}]",
            release("v0.68.0", true, false),
            release("v0.67.0-rc.1", false, false),
            release("v0.67.0", false, true),
            release("reporter-v1.2.0", false, false),
            release("v0.66.0", false, false),
        ));
        assert_eq!(
            versions(&listed, "0.64.0", "0.68.0"),
            (vec!["0.66.0".to_string()], false)
        );
    }

    #[test]
    fn leaves_out_a_release_newer_than_the_offered_one() {
        let listed = page(&format!(
            "[{},{}]",
            release("v0.68.0", false, false),
            release("v0.67.0", false, false),
        ));
        assert_eq!(
            versions(&listed, "0.64.0", "0.67.0"),
            (vec!["0.67.0".to_string()], false)
        );
    }

    #[test]
    fn says_when_a_page_reaches_the_installed_version() {
        let older = page(&format!("[{}]", release("v0.63.0", false, false)));
        assert_eq!(versions(&older, "0.64.0", "0.67.0"), (vec![], true));
        let newer = page(&format!("[{}]", release("v0.65.0", false, false)));
        assert_eq!(
            versions(&newer, "0.64.0", "0.67.0"),
            (vec!["0.65.0".to_string()], false)
        );
    }

    #[test]
    fn a_backport_listed_first_does_not_end_the_reading() {
        let listed = page(&format!(
            "[{},{},{}]",
            release("v0.64.1", false, false),
            release("v0.67.0", false, false),
            release("v0.66.0", false, false),
        ));
        assert_eq!(
            versions(&listed, "0.65.0", "0.67.0"),
            (vec!["0.67.0".to_string(), "0.66.0".to_string()], false)
        );
    }

    #[test]
    fn reads_a_release_without_notes_as_empty() {
        let listed = page(
            r#"[{"tag_name":"v0.65.0","draft":false,"prerelease":false,"published_at":null,"html_url":"https://github.com/PiwiTests/piwi/releases/tag/v0.65.0","body":null}]"#,
        );
        let (selected, _) =
            select_releases(&listed, &Version::new(0, 64, 0), &Version::new(0, 65, 0));
        assert_eq!(selected[0].body, "");
        assert_eq!(selected[0].date, None);
    }

    /// The updater section of an overlay, read the way the plugin reads it.
    fn overlay_updater(json: &str) -> tauri_plugin_updater::Config {
        let overlay: serde_json::Value = serde_json::from_str(json).unwrap();
        serde_json::from_value(overlay["plugins"]["updater"].clone()).unwrap()
    }

    /// `/S` is the silent install. The relaunch (`/R`) is not part of the install mode: the plugin adds it to every
    /// install that is not built with `restart_after_install(false)`, which `desktop_install_update` never asks for.
    #[test]
    fn the_exe_channel_installs_quietly() {
        let config = overlay_updater(include_str!("../tauri.updater.nsis.conf.json"));
        let windows = config
            .windows
            .expect("the .exe overlay sets the Windows install mode");
        assert_eq!(windows.install_mode.nsis_args(), ["/S"]);
    }

    #[test]
    fn the_msi_channel_keeps_its_progress_bar() {
        let config = overlay_updater(include_str!("../tauri.updater.conf.json"));
        let windows = config.windows.unwrap_or_default();
        assert_eq!(windows.install_mode.msiexec_args(), ["/passive"]);
    }
}

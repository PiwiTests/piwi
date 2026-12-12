// The desktop app as a run target of one team instance (Run on my machine).
//
// The bundled server runs the request host and asks the person in the window;
// the shell keeps what must stay on this machine and starts the runs:
//
// - the instance's key, in the OS keychain, never in the window: the shell
//   takes it from the server once the device flow gave it, and hands it back
//   after each start of the server (`hand_kept_key`);
// - the folders linked to the instance's projects, per instance, in
//   `settings.json`, so connecting to an earlier instance finds them again;
// - the run after **Run**: the shell takes the request token and the command
//   from the server itself, writes the token to a file this user alone reads,
//   starts the folder's Playwright with it, tells the server the run started
//   and ended, and stops it when the requester stops it from the dashboard.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Manager as _};
use tauri_plugin_dialog::{DialogExt as _, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_store::StoreExt as _;

use crate::mcp_clients::ServerInfo;
use crate::STORE_FILE;

/// Store key of the instance the app takes run requests from.
const INSTANCE_KEY: &str = "runTargetInstance";
/// Store key of `{ instance → { project id → folder } }`.
const LINKS_KEY: &str = "instanceLinks";
/// The keychain service Piwi Desktop keeps the instance's key under.
const DESKTOP_KEYCHAIN_SERVICE: &str = "Piwi Desktop run requests";
/// The keychain service Piwi Runner keeps the instance's key under: the two apps are on the same machine, and each
/// holds its own key for the same instance.
const RUNNER_KEYCHAIN_SERVICE: &str = "Piwi Runner run requests";
/// The start of the name of each requested run's private folder in the temp dir, per app, so neither app's sweep
/// (`sweep_leftover_request_dirs`) reaches the other's.
const REQUEST_DIR_PREFIX: &str = if cfg!(feature = "runner") {
    "piwi-runner-request-"
} else {
    "piwi-request-"
};
/// How old a requested run's folder left in the temp dir by an earlier launch must be before the sweep at startup
/// removes it.
const LEFTOVER_REQUEST_DIR_AGE: Duration = Duration::from_secs(24 * 60 * 60);
/// The most characters a requested run's arguments may take, each counted with one separator, as the editor counts
/// them (`REQUESTED_RUN_ARGS_MAX_CHARS` in `packages/editor/src/request-run.ts`).
const REQUEST_ARGS_MAX_CHARS: usize = 24_000;
/// How long the server gets, as the app quits, to take the end of each requested run still held.
const QUIT_END_TIMEOUT: Duration = Duration::from_secs(2);
/// How long the quit waits, in all, for the server to take those ends.
const QUIT_ENDS_WITHIN: Duration = Duration::from_secs(3);
/// Why a requested run does not start as the app quits.
const QUITTING: &str = "the app is quitting";
/// The keychain service the instance's key is kept under, its account the instance's URL.
const KEYCHAIN_SERVICE: &str = if cfg!(feature = "runner") {
    RUNNER_KEYCHAIN_SERVICE
} else {
    DESKTOP_KEYCHAIN_SERVICE
};

/// The key read from the keychain, so it is read once a launch.
#[derive(Default)]
pub struct KeptKey(Mutex<Option<(String, String)>>);

/// The run each requested run started, by request id, for a stop from the
/// dashboard, and whether the app is quitting.
#[derive(Default)]
pub struct RequestedRuns(Mutex<HashMap<String, RequestedRun>>, AtomicBool);

/// A requested run the shell is starting or running: its run id once spawned,
/// whether the dashboard stopped it before then, the linked folder it runs in
/// and its private folder once checked, and how it ended until the server has
/// taken that.
#[derive(Default)]
pub struct RequestedRun {
    run: Option<u32>,
    stop: bool,
    folder: Option<PathBuf>,
    dir: Option<PathBuf>,
    ended: Option<(Option<i32>, bool)>,
}

impl RequestedRuns {
    /// Hold request `id` before the server hands its launch over, so a stop
    /// that arrives from then on is kept for it; refused for a request already
    /// held, being launched or running, and once the app quits.
    fn hold(&self, id: &str) -> Result<(), String> {
        let mut runs = self.0.lock().unwrap();
        if self.quitting() {
            return Err(QUITTING.into());
        }
        if runs.contains_key(id) {
            return Err("this request is already starting or running".into());
        }
        runs.insert(id.to_string(), RequestedRun::default());
        Ok(())
    }

    /// Take `folder` for request `id`, held, with its private folder `dir`,
    /// unless another requested run holds it or the app quits. Answers whether
    /// a stop came for it meanwhile.
    fn hold_folder(&self, id: &str, folder: &Path, dir: &Path) -> Result<bool, String> {
        let mut runs = self.0.lock().unwrap();
        if self.quitting() {
            return Err(QUITTING.into());
        }
        if runs.iter().any(|(other, run)| other != id && run.folder.as_deref() == Some(folder)) {
            return Err(FOLDER_BUSY.into());
        }
        let held = runs.get_mut(id).ok_or(QUITTING)?;
        held.folder = Some(folder.to_path_buf());
        held.dir = Some(dir.to_path_buf());
        Ok(held.stop)
    }

    /// Forget every requested run still held, removing each one's private
    /// folder, and hand each request id to `end` with how its run ended: a run
    /// with no end yet ends stopped. Called as the app quits.
    fn end_all(&self, mut end: impl FnMut(&str, Option<i32>, bool)) {
        let held: Vec<(String, RequestedRun)> = self.0.lock().unwrap().drain().collect();
        for (id, run) in held {
            if let Some(dir) = &run.dir {
                let _ = std::fs::remove_dir_all(dir);
            }
            let (code, stopped) = run.ended.unwrap_or((None, true));
            end(&id, code, stopped);
        }
    }

    /// The request ids held now, starting or running, which the server is
    /// told of after each start so it ends only the requests the shell lost.
    fn ids(&self) -> Vec<String> {
        let runs = self.0.lock().unwrap();
        let mut ids: Vec<String> =
            runs.iter().filter(|(_, run)| run.ended.is_none()).map(|(id, _)| id.clone()).collect();
        ids.sort();
        ids
    }

    /// How each held run ended that the server has not taken yet, by request
    /// id: its exit code and whether it was stopped.
    fn outcomes(&self) -> Vec<(String, Option<i32>, bool)> {
        let runs = self.0.lock().unwrap();
        let mut outcomes: Vec<_> = runs
            .iter()
            .filter_map(|(id, run)| run.ended.map(|(code, stopped)| (id.clone(), code, stopped)))
            .collect();
        outcomes.sort();
        outcomes
    }

    /// Keep how the run of request `id` ended until the server takes it; its
    /// folders are free from then on.
    fn end(&self, id: &str, code: Option<i32>, stopped: bool) {
        if let Some(held) = self.0.lock().unwrap().get_mut(id) {
            held.ended = Some((code, stopped));
            held.run = None;
            held.folder = None;
            held.dir = None;
        }
    }

    /// The server took how the run of request `id` ended: forget the request.
    /// A request whose run has not ended stays.
    fn told_ended(&self, id: &str) {
        let mut runs = self.0.lock().unwrap();
        if runs.get(id).is_some_and(|run| run.ended.is_some()) {
            runs.remove(id);
        }
    }

    /// Forget the ended requests the server names in the `ended` of its answer.
    fn told_ended_in(&self, answer: &Value) {
        for id in answer.get("ended").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
            self.told_ended(id);
        }
    }

    /// The app is quitting: from now on the quit tells the server how the
    /// held runs ended (`end_all`).
    fn quit(&self) {
        let _held = self.0.lock().unwrap();
        self.1.store(true, Ordering::SeqCst);
    }

    /// Whether the app is quitting (`quit`).
    fn quitting(&self) -> bool {
        self.1.load(Ordering::SeqCst)
    }

    /// The private folders of the requested runs held now.
    fn dirs(&self) -> HashSet<PathBuf> {
        self.0.lock().unwrap().values().filter_map(|run| run.dir.clone()).collect()
    }

    /// Mark request `id` stopped and answer the run it started; `None` for a
    /// request still starting, whose run is stopped once it has an id, or one
    /// not held here.
    fn stop(&self, id: &str) -> Option<u32> {
        let mut runs = self.0.lock().unwrap();
        let held = runs.get_mut(id).filter(|held| held.ended.is_none())?;
        held.stop = true;
        held.run
    }
}

/// Tell the server how the run of request `id` ended, and forget the request
/// once it took that. Otherwise the shell keeps it, for the next server start
/// (`hand_kept_key`) or the quit (`end_all`).
fn tell_ended(
    server: &ServerInfo,
    runs: &RequestedRuns,
    id: &str,
    code: Option<i32>,
    stopped: bool,
) -> Result<(), String> {
    local_call(
        server,
        "POST",
        &format!("/api/desktop/run-target/requests/{id}/ended"),
        Some(&json!({ "code": code, "stopped": stopped })),
    )?;
    runs.told_ended(id);
    Ok(())
}

/// The ended runs for the server, as `PUT /key` hands them.
fn outcomes_json(runs: &RequestedRuns) -> Vec<Value> {
    runs.outcomes()
        .into_iter()
        .map(|(id, code, stopped)| json!({ "id": id, "code": code, "stopped": stopped }))
        .collect()
}

/// Why a requested run does not start in a folder another run is going in.
const FOLDER_BUSY: &str = "another run is going in the linked folder: run this one once it ends";

/// Whether a requested run's arguments stay within `REQUEST_ARGS_MAX_CHARS`,
/// counted in UTF-16 units as the editor counts them.
fn args_within_cap(args: &[String]) -> bool {
    args.iter().map(|arg| arg.encode_utf16().count() + 1).sum::<usize>() <= REQUEST_ARGS_MAX_CHARS
}

/// The app is quitting: a requested run that ends from now on is told to the
/// server by `end_requested_runs_on_quit` alone. Runs before the local runs
/// are stopped.
pub(crate) fn quit_requested_runs(app: &AppHandle) {
    if let Some(runs) = app.try_state::<RequestedRuns>() {
        runs.quit();
    }
}

/// The app is quitting: tell the server, while it is still up, that every
/// requested run it still holds ended, and remove their private folders. Runs
/// before the server stops (`shut_down`), after the local runs were stopped.
pub(crate) fn end_requested_runs_on_quit(app: &AppHandle) {
    let Some(runs) = app.try_state::<RequestedRuns>() else {
        return;
    };
    runs.quit();
    let Some(server) = server_info(app).map(std::sync::Arc::new) else {
        runs.end_all(|_, _, _| {});
        return;
    };
    let mut posts = Vec::new();
    runs.end_all(|id, code, stopped| {
        let (server, path) = (server.clone(), format!("/api/desktop/run-target/requests/{id}/ended"));
        posts.push(move || {
            let body = json!({ "code": code, "stopped": stopped });
            let _ = local_call_within(&server, "POST", &path, Some(&body), QUIT_END_TIMEOUT);
        });
    });
    run_all_within(posts, QUIT_ENDS_WITHIN);
}

/// Run each of `posts` on its own thread, and wait until all are done or
/// `within` has passed.
fn run_all_within(posts: Vec<impl FnOnce() + Send + 'static>, within: Duration) {
    let deadline = std::time::Instant::now() + within;
    let (done, finished) = std::sync::mpsc::channel();
    let count = posts.len();
    for post in posts {
        let done = done.clone();
        std::thread::spawn(move || {
            post();
            let _ = done.send(());
        });
    }
    for _ in 0..count {
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        if finished.recv_timeout(left).is_err() {
            return;
        }
    }
}

/// Remove the requested runs' private folders an earlier launch left in the
/// temp dir: only this app's, only those older than `LEFTOVER_REQUEST_DIR_AGE`,
/// never one a requested run of this launch holds. On its own thread, at startup.
pub(crate) fn sweep_leftover_request_dirs(app: &AppHandle) {
    let in_use = app.try_state::<RequestedRuns>().map(|runs| runs.dirs()).unwrap_or_default();
    std::thread::spawn(move || {
        sweep_request_dirs(&std::env::temp_dir(), REQUEST_DIR_PREFIX, LEFTOVER_REQUEST_DIR_AGE, &in_use);
    });
}

/// Remove each folder in `root` named `prefix…` that is older than `age` and
/// not in `in_use`. A link or a file of that name is left alone.
fn sweep_request_dirs(root: &Path, prefix: &str, age: Duration, in_use: &HashSet<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let now = std::time::SystemTime::now();
    for entry in entries.flatten() {
        if !entry.file_name().to_string_lossy().starts_with(prefix) {
            continue;
        }
        let Ok(meta) = entry.path().symlink_metadata() else {
            continue;
        };
        let old = meta
            .modified()
            .ok()
            .and_then(|at| now.duration_since(at).ok())
            .is_some_and(|since| since >= age);
        let path = entry.path();
        if meta.is_dir() && old && !in_use.contains(&path) {
            let _ = std::fs::remove_dir_all(&path);
        }
    }
}

/// A request id: 32 lowercase hex digits, as `@piwitests/core/run-request` writes it.
pub(crate) fn valid_request_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// An instance URL the server named: http(s), with no space or control character.
fn valid_instance(url: &str) -> bool {
    (url.starts_with("https://") || url.starts_with("http://"))
        && url.len() <= 500
        && !url.chars().any(|c| c.is_whitespace() || c.is_control())
}

fn connected_instance(app: &AppHandle) -> Option<String> {
    app.store(STORE_FILE)
        .ok()
        .and_then(|s| s.get(INSTANCE_KEY))
        .and_then(|v| v.as_str().map(str::to_string))
        .filter(|url| valid_instance(url))
}

fn all_links(app: &AppHandle) -> HashMap<String, HashMap<String, String>> {
    app.store(STORE_FILE)
        .ok()
        .and_then(|s| s.get(LINKS_KEY))
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default()
}

/// The folders linked for `instance`'s projects.
fn links_of(app: &AppHandle, instance: &str) -> HashMap<String, String> {
    all_links(app).remove(instance).unwrap_or_default()
}

fn write_links(app: &AppHandle, instance: &str, links: HashMap<String, String>) -> Result<(), String> {
    let mut all = all_links(app);
    if links.is_empty() {
        all.remove(instance);
    } else {
        all.insert(instance.to_string(), links);
    }
    let store = app.store(STORE_FILE).map_err(|e| e.to_string())?;
    store.set(LINKS_KEY, json!(all));
    store.save().map_err(|e| e.to_string())
}

#[cfg(any(target_os = "macos", target_os = "linux", windows))]
mod keychain {
    use super::KEYCHAIN_SERVICE;

    fn entry(instance: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(KEYCHAIN_SERVICE, instance).map_err(|e| e.to_string())
    }

    pub fn keep(instance: &str, key: &str) -> Result<(), String> {
        entry(instance)?.set_password(key).map_err(|e| e.to_string())
    }

    pub fn read(instance: &str) -> Result<Option<String>, String> {
        match entry(instance)?.get_password() {
            Ok(key) => Ok(Some(key)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    pub fn forget(instance: &str) -> Result<(), String> {
        match entry(instance)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
mod keychain {
    const NONE: &str = "this system has no keychain the app can use";
    pub fn keep(_: &str, _: &str) -> Result<(), String> {
        Err(NONE.into())
    }
    pub fn read(_: &str) -> Result<Option<String>, String> {
        Err(NONE.into())
    }
    pub fn forget(_: &str) -> Result<(), String> {
        Ok(())
    }
}

fn server_info(app: &AppHandle) -> Option<ServerInfo> {
    app.try_state::<ServerInfo>().map(|server| ServerInfo {
        port: server.port,
        token: server.token.clone(),
    })
}

/// Call the bundled server with the app's token: `path` is built from validated
/// parts only. Answers the JSON body of a 2xx, or the server's message. The token
/// goes only to a server that first proves it holds it
/// ([`crate::connect_proving_token`]).
pub(crate) fn local_call(
    server: &ServerInfo,
    method: &str,
    path: &str,
    body: Option<&serde_json::Value>,
) -> Result<serde_json::Value, String> {
    local_call_within(server, method, path, body, Duration::from_secs(60))
}

/// `local_call`, waiting at most `timeout` for each read of the answer.
fn local_call_within(
    server: &ServerInfo,
    method: &str,
    path: &str,
    body: Option<&serde_json::Value>,
    timeout: Duration,
) -> Result<serde_json::Value, String> {
    use std::io::{Read, Write};
    let mut stream = crate::connect_proving_token(server.port, &server.token)?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    stream
        .write_all(local_request(server, method, path, body).as_bytes())
        .map_err(|e| e.to_string())?;
    let mut response = Vec::new();
    stream.read_to_end(&mut response).map_err(|e| e.to_string())?;
    let body = crate::repro::http_body(&response)?;
    if body.is_empty() {
        return Ok(serde_json::Value::Null);
    }
    serde_json::from_slice(body).map_err(|_| "the local server sent something other than JSON".to_string())
}

/// The request `local_call` sends. Every method that sends a body (all but GET and DELETE) says
/// it is JSON, with or without one, as the server's routes require.
fn local_request(server: &ServerInfo, method: &str, path: &str, body: Option<&serde_json::Value>) -> String {
    let payload = body.map(|b| b.to_string()).unwrap_or_default();
    let mut request = format!(
        "{method} {path} HTTP/1.0\r\nHost: 127.0.0.1:{}\r\nx-piwi-token: {}\r\nAccept: application/json\r\nConnection: close\r\n",
        server.port, server.token
    );
    if !matches!(method, "GET" | "DELETE") {
        request.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            payload.len()
        ));
    }
    request.push_str("\r\n");
    request.push_str(&payload);
    request
}

fn log(app: &AppHandle, line: &str) {
    if let Some(log) = app.try_state::<crate::LogFile>() {
        crate::append_log(&log.0, &format!("run requests: {line}"));
    }
}

/// Hand the server the kept key of the connected instance, with its folders,
/// the requested runs held (`running`), how the held runs that ended did end
/// (`ended`, forgotten once the server names them back) and the folders the
/// local runs are going in (`localRuns`): after each start of the server, and
/// whenever the folders change. Nothing without a connected instance, so the keychain is
/// read only then.
pub(crate) fn hand_kept_key(app: &AppHandle) {
    let Some(instance) = connected_instance(app) else {
        return;
    };
    let Some(server) = server_info(app) else {
        return;
    };
    let key = match kept_key(app, &instance) {
        Ok(Some(key)) => key,
        Ok(None) => {
            log(app, "no key in the keychain for the connected instance");
            return;
        }
        Err(e) => {
            log(app, &format!("could not read the key from the keychain: {e}"));
            return;
        }
    };
    let runs = app.try_state::<RequestedRuns>();
    let body = json!({
        "instance": instance,
        "key": key,
        "links": links_of(app, &instance),
        "running": runs.as_ref().map(|runs| runs.ids()).unwrap_or_default(),
        "ended": runs.as_ref().map(|runs| outcomes_json(runs)).unwrap_or_default(),
        "localRuns": local_runs(app),
    });
    match local_call(&server, "PUT", "/api/desktop/run-target/key", Some(&body)) {
        Ok(answer) => {
            if let Some(runs) = &runs {
                runs.told_ended_in(&answer);
            }
        }
        Err(e) => log(app, &format!("could not hand the key to the server: {e}")),
    }
}

/// The key this app keeps for `instance`: the one read last, else the keychain's, which is read once a launch. None
/// when the keychain holds none.
pub(crate) fn kept_key(app: &AppHandle, instance: &str) -> Result<Option<String>, String> {
    let cached = app
        .try_state::<KeptKey>()
        .and_then(|kept| kept.0.lock().unwrap().clone())
        .filter(|(url, _)| url == instance)
        .map(|(_, key)| key);
    if cached.is_some() {
        return Ok(cached);
    }
    let read = keychain::read(instance)?;
    if let (Some(key), Some(kept)) = (&read, app.try_state::<KeptKey>()) {
        *kept.0.lock().unwrap() = Some((instance.to_string(), key.clone()));
    }
    Ok(read)
}

/// The team project the folder `folder` is also linked to on the connected instance, as the instance and the project's
/// id ([`team_project_in`]). None without a connected instance or such a link.
pub(crate) fn team_project_of_folder(app: &AppHandle, folder: &Path) -> Option<(String, u64)> {
    let instance = connected_instance(app)?;
    let project = team_project_in(&links_of(app, &instance), folder)?;
    Some((instance, project))
}

/// The project of `links` (`{ project id → folder }`) linked to `folder`, compared by real path, the lowest id when
/// several are.
fn team_project_in(links: &HashMap<String, String>, folder: &Path) -> Option<u64> {
    let own = crate::runner::real_path(folder);
    links
        .iter()
        .filter(|(_, linked)| crate::runner::real_path(Path::new(linked.as_str())) == own)
        .filter_map(|(id, _)| id.parse::<u64>().ok().filter(|id| *id > 0))
        .min()
}

/// The linked folders the local runs are going in, requested runs among them.
fn local_runs(app: &AppHandle) -> Vec<String> {
    let folders = app.try_state::<crate::runner::LocalRuns>().map(|runs| runs.folders()).unwrap_or_default();
    folders.iter().map(|folder| folder.to_string_lossy().into_owned()).collect()
}

/// Tell the server the folders the local runs are going in, after a local run
/// started or ended, so a request waiting for one of them is checked again
/// once it frees up. On its own thread, one call at a time, each sending the
/// folders as they are when it is made; nothing without a connected instance.
pub(crate) fn hand_local_runs(app: &AppHandle) {
    static SENDING: Mutex<()> = Mutex::new(());
    if connected_instance(app).is_none() {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let _sending = SENDING.lock().unwrap_or_else(|e| e.into_inner());
        let Some(server) = server_info(&app) else {
            return;
        };
        let body = json!({ "folders": local_runs(&app) });
        if let Err(e) = local_call(&server, "PUT", "/api/desktop/run-target/local-runs", Some(&body)) {
            log(&app, &format!("could not tell the server the local runs: {e}"));
        }
    });
}

/// Hand the server the folders linked for `instance`'s projects, naming the
/// instance: the server leaves them aside when it connected to another since.
fn hand_links(app: &AppHandle, instance: &str) -> Result<(), String> {
    let server = server_info(app).ok_or("the local server is not running")?;
    let body = json!({ "instance": instance, "links": links_of(app, instance) });
    local_call(&server, "PUT", "/api/desktop/run-target/links", Some(&body)).map(|_| ())
}

/// Keep the key the device flow just gave in the keychain, and connect with it.
#[tauri::command]
pub async fn desktop_keep_run_target_key(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let server = server_info(&app).ok_or("the local server is not running")?;
        let answer = local_call(&server, "POST", "/api/desktop/run-target/key", None)?;
        let instance = answer.get("instance").and_then(|v| v.as_str()).unwrap_or_default();
        let key = answer.get("key").and_then(|v| v.as_str()).unwrap_or_default();
        if !valid_instance(instance) || !key.starts_with("pd_") {
            return Err("the local server named no key to keep".to_string());
        }
        if let Some(previous) = connected_instance(&app).filter(|p| p != instance) {
            let _ = keychain::forget(&previous);
        }
        keychain::keep(instance, key).map_err(|e| format!("could not keep the key in the keychain: {e}"))?;
        let store = app.store(STORE_FILE).map_err(|e| e.to_string())?;
        store.set(INSTANCE_KEY, json!(instance));
        store.save().map_err(|e| e.to_string())?;
        if let Some(kept) = app.try_state::<KeptKey>() {
            *kept.0.lock().unwrap() = Some((instance.to_string(), key.to_string()));
        }
        hand_kept_key(&app);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Forget the connected instance on this machine: its key leaves the keychain
/// and the cache, and the instance leaves the store. The folders stay, for a
/// later connection to the same instance.
fn forget_kept_key(app: &AppHandle) -> Result<(), String> {
    if let Some(instance) = connected_instance(app) {
        keychain::forget(&instance).map_err(|e| format!("could not remove the key from the keychain: {e}"))?;
    }
    if let Some(kept) = app.try_state::<KeptKey>() {
        *kept.0.lock().unwrap() = None;
    }
    let store = app.store(STORE_FILE).map_err(|e| e.to_string())?;
    store.delete(INSTANCE_KEY);
    store.save().map_err(|e| e.to_string())
}

/// Disconnect from the instance: the key leaves the keychain and the server.
/// The folders stay, for a later connection to the same instance.
#[tauri::command]
pub async fn desktop_forget_run_target(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        forget_kept_key(&app)?;
        if let Some(server) = server_info(&app) {
            local_call(&server, "DELETE", "/api/desktop/run-target/key", None)?;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The instance revoked the key of the connected instance: forget it here, so
/// the next start of the server does not hand it back. Nothing for another
/// instance than the connected one, whose key is not the one revoked.
fn key_revoked(app: &AppHandle, instance: &str) {
    if connected_instance(app).as_deref() != Some(instance) {
        return;
    }
    if let Err(e) = forget_kept_key(app) {
        log(app, &format!("could not forget the revoked key: {e}"));
    }
}

/// The folders linked for the connected instance's projects.
#[tauri::command]
pub fn desktop_request_folders(app: AppHandle) -> HashMap<String, String> {
    connected_instance(&app)
        .map(|instance| links_of(&app, &instance))
        .unwrap_or_default()
}


/// The folders `desktop_find_request_folders` found, by instance and project
/// id, with the number of the search that found them: `desktop_link_request_folder`
/// links one by that number and its place in the list, so the window names a
/// place, never a path, and a list a later search replaced links nothing.
#[derive(Default)]
pub struct FoundFolders {
    searches: AtomicU64,
    found: Mutex<HashMap<(String, String), (u64, Vec<PathBuf>)>>,
}

/// What `desktop_find_request_folders` answers.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestFolderSearch {
    /// The search's number, which `desktop_link_request_folder` takes back.
    search: u64,
    folders: Vec<crate::folder_search::FolderCandidate>,
    /// Every place was searched whole: an empty list then means nothing is there.
    complete: bool,
    /// The project's repository as the instance names it, without its scheme (`github.com/acme/shop`).
    repository: Option<String>,
}

/// What the shell looks for a request's folder with, read from its own server
/// by the request's id (`POST /api/desktop/run-target/requests/:id/folder-search`),
/// never from the window.
struct FolderSearchInput {
    project_id: String,
    specs: Vec<String>,
    repository_url: Option<String>,
    run_folders: Vec<String>,
}

/// Read what to look for a request's folder with, and with `hints` what the
/// instance says helps find it, from the bundled server.
fn folder_search_of(server: &ServerInfo, request_id: &str, hints: bool) -> Result<FolderSearchInput, String> {
    let answer = local_call(
        server,
        "POST",
        &format!("/api/desktop/run-target/requests/{request_id}/folder-search"),
        Some(&json!({ "hints": hints })),
    )?;
    let project_id = answer
        .get("projectId")
        .and_then(|v| v.as_u64())
        .map(|id| id.to_string())
        .filter(|id| crate::runner::valid_project_id(id))
        .ok_or("no project")?;
    let texts = |name: &str, max: usize| -> Vec<String> {
        answer
            .get(name)
            .and_then(|v| v.as_array())
            .map(|list| list.iter().filter_map(|v| v.as_str()).take(max).map(str::to_string).collect())
            .unwrap_or_default()
    };
    let repository_url = answer
        .get("repositoryUrl")
        .and_then(|v| v.as_str())
        .filter(|url| url.len() <= 500 && (url.starts_with("https://") || url.starts_with("http://")))
        .map(str::to_string);
    let run_folders = texts("runFolders", 5)
        .into_iter()
        .filter(|folder| folder.len() <= 500 && crate::folder_search::is_local_absolute(folder))
        .collect();
    Ok(FolderSearchInput { project_id, specs: texts("specs", 200), repository_url, run_folders })
}

/// `folder_search_of` on a blocking thread, for a request id the window names.
async fn request_folder_search(app: &AppHandle, request_id: &str, hints: bool) -> Result<FolderSearchInput, String> {
    if !valid_request_id(request_id) {
        return Err("invalid request id".into());
    }
    let server = server_info(app).ok_or("the local server is not running")?;
    let asked = request_id.to_string();
    tauri::async_runtime::spawn_blocking(move || folder_search_of(&server, &asked, hints))
        .await
        .map_err(|e| e.to_string())?
}

/// Look for the folders on this machine that hold the Playwright config and
/// some of the spec paths of a request the window asks about, for its
/// project, other than the folder linked to it: the folders the person's own
/// runs of it came from and the clones of its repository, as the instance
/// tells them, then next to the folders linked to any project and in the usual
/// code folders of the home folder; never a folder under the app's data folder
/// or the temp folder. The window names the request alone: the shell reads
/// the rest from its own server, and keeps what it found for
/// `desktop_link_request_folder`.
#[tauri::command]
pub async fn desktop_find_request_folders(
    app: AppHandle,
    request_id: String,
) -> Result<RequestFolderSearch, String> {
    let FolderSearchInput { project_id, specs, repository_url, run_folders } =
        request_folder_search(&app, &request_id, true).await?;
    let instance = connected_instance(&app).ok_or("no team instance is connected")?;
    let links = links_of(&app, &instance);
    let skipped: Vec<PathBuf> = links.get(&project_id).map(PathBuf::from).into_iter().collect();
    let mut linked: Vec<PathBuf> = links.into_values().map(PathBuf::from).collect();
    linked.extend(crate::runner::read_links(&app).into_values().map(|r| PathBuf::from(r.path)));
    let excluded: Vec<PathBuf> = app
        .path()
        .app_data_dir()
        .into_iter()
        .chain(std::iter::once(std::env::temp_dir()))
        .collect();
    let repository = repository_url
        .as_deref()
        .map(|url| url.trim_start_matches("https://").trim_start_matches("http://").to_string());
    let (folders, complete) = tauri::async_runtime::spawn_blocking(move || {
        let home = crate::folder_search::home_folder();
        crate::folder_search::find_request_folders(
            &run_folders,
            &linked,
            &specs,
            repository_url.as_deref(),
            &excluded,
            &skipped,
            home.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())?;
    let state = app.state::<FoundFolders>();
    let search = state.searches.fetch_add(1, Ordering::SeqCst) + 1;
    let paths = folders.iter().map(|folder| PathBuf::from(&folder.path)).collect();
    state.found.lock().unwrap().insert((instance, project_id), (search, paths));
    Ok(RequestFolderSearch { search, folders, complete, repository })
}

/// Whether the person, in a native dialog the window cannot answer, says to
/// use `folder` for the project a request named.
async fn confirmed_found_folder(app: &AppHandle, folder: &Path) -> bool {
    let asking = app.clone();
    let shown = folder.to_string_lossy().into_owned();
    let words = crate::shell_words::shell_words(app);
    tauri::async_runtime::spawn_blocking(move || {
        asking
            .dialog()
            .message(format!("{shown}\n\n{}", words.say("shell_useFolderBody", &[])))
            .title(words.say("shell_useFolderTitle", &[]))
            .kind(MessageDialogKind::Info)
            .buttons(MessageDialogButtons::OkCancelCustom(
                words.say("shell_useFolderButton", &[]),
                words.say("shell_cancel", &[]),
            ))
            .blocking_show()
    })
    .await
    .unwrap_or(false)
}

/// The folder to link once the person picked `picked` for a request whose
/// tests are `specs`: a folder above or below it that holds them when the
/// picked one does not (`folder_search::better_folder`) and the person says
/// so in a native dialog the window cannot answer, else `picked`.
async fn confirmed_request_folder(app: &AppHandle, picked: String, specs: Vec<String>) -> String {
    let asking = app.clone();
    let kept = picked.clone();
    let words = crate::shell_words::shell_words(app);
    tauri::async_runtime::spawn_blocking(move || {
        let Some(better) = crate::folder_search::better_folder(Path::new(&picked), &specs) else {
            return picked;
        };
        let better = better.to_string_lossy().into_owned();
        let use_better = asking
            .dialog()
            .message(format!(
                "{}\n\n{}",
                words.say("shell_betterFolderNotIn", &[("folder", &picked)]),
                words.say("shell_betterFolderIn", &[("folder", &better)])
            ))
            .title(words.say("shell_betterFolderTitle", &[]))
            .kind(MessageDialogKind::Info)
            .buttons(MessageDialogButtons::OkCancelCustom(
                words.say("shell_betterFolderLink", &[]),
                words.say("shell_betterFolderKeep", &[]),
            ))
            .blocking_show();
        if use_better { better } else { picked }
    })
    .await
    .unwrap_or(kept)
}

/// Link the folder of the project of a request the window asks about: with
/// `found`, the folder at that place of what search number `search` of
/// `desktop_find_request_folders` found for it, once the person says so in a
/// native dialog; else the one the person picks in the shell's own picker,
/// where a folder above or below the one picked is offered when only it holds
/// the request's tests. The window names the request alone: the shell reads its
/// project and spec paths from its own server. `None` when the person cancels.
#[tauri::command]
pub async fn desktop_link_request_folder(
    app: AppHandle,
    request_id: String,
    found: Option<usize>,
    search: Option<u64>,
) -> Result<Option<String>, String> {
    let FolderSearchInput { project_id, specs, .. } = request_folder_search(&app, &request_id, false).await?;
    let instance = connected_instance(&app).ok_or("no team instance is connected")?;
    let key = (instance.clone(), project_id.clone());
    let folder = match found {
        Some(place) => {
            let path = app
                .state::<FoundFolders>()
                .found
                .lock()
                .unwrap()
                .get(&key)
                .filter(|(number, _)| Some(*number) == search)
                .and_then(|(_, paths)| paths.get(place).cloned())
                .ok_or("that folder is no longer offered: look for it again")?;
            if !path.is_dir() || crate::folder_search::find_config(&path).is_none() {
                return Err("that folder no longer holds the Playwright config: look for it again".into());
            }
            if !confirmed_found_folder(&app, &path).await {
                return Ok(None);
            }
            path.to_string_lossy().into_owned()
        }
        None => {
            let linked: Vec<PathBuf> = links_of(&app, &instance).into_values().map(PathBuf::from).collect();
            let start = tauri::async_runtime::spawn_blocking(move || crate::runner::pick_start_near(linked))
                .await
                .ok()
                .flatten()
                .map(|p| p.to_string_lossy().into_owned());
            // The shell's own words: nothing the window or the instance says reaches the picker's title.
            let title = crate::shell_words::shell_words(&app).say("shell_pickFolderTitle", &[]);
            let Some(picked) = crate::runner::desktop_pick_folder(app.clone(), Some(title), start).await
            else {
                return Ok(None);
            };
            confirmed_request_folder(&app, picked, specs).await
        }
    };
    let mut links = links_of(&app, &instance);
    links.insert(project_id, folder.clone());
    write_links(&app, &instance, links)?;
    app.state::<FoundFolders>().found.lock().unwrap().remove(&key);
    let handed = app.clone();
    tauri::async_runtime::spawn_blocking(move || hand_links(&handed, &instance))
        .await
        .map_err(|e| e.to_string())??;
    Ok(Some(folder))
}

/// Unlink the folder of one of the connected instance's projects.
#[tauri::command]
pub async fn desktop_unlink_request_folder(app: AppHandle, project_id: String) -> Result<(), String> {
    if !crate::runner::valid_project_id(&project_id) {
        return Err("invalid project id".into());
    }
    let instance = connected_instance(&app).ok_or("no team instance is connected")?;
    let mut links = links_of(&app, &instance);
    links.remove(&project_id);
    write_links(&app, &instance, links)?;
    let handed = app.clone();
    tauri::async_runtime::spawn_blocking(move || hand_links(&handed, &instance))
        .await
        .map_err(|e| e.to_string())?
}

/// Link the folder of this app's project `local_project_id` to the connected
/// instance's project `team_project_id` (Compare with team instance), without
/// a request. The window names both ids alone: the shell reads the folder from
/// its own links of this app's projects, never from the window.
#[tauri::command]
pub async fn desktop_link_team_project(
    app: AppHandle,
    team_project_id: String,
    local_project_id: String,
) -> Result<String, String> {
    if !crate::runner::valid_project_id(&team_project_id) || !crate::runner::valid_project_id(&local_project_id) {
        return Err("invalid project id".into());
    }
    let instance = connected_instance(&app).ok_or("no team instance is connected")?;
    let folder = crate::runner::read_links(&app)
        .remove(&local_project_id)
        .map(|link| link.path)
        .ok_or("this project has no folder linked on this machine")?;
    if !Path::new(&folder).is_dir() {
        return Err("this project's folder is no longer on this machine".into());
    }
    let links = linked_to_one_team_project(links_of(&app, &instance), &team_project_id, &folder)?;
    write_links(&app, &instance, links)?;
    let handed = app.clone();
    tauri::async_runtime::spawn_blocking(move || hand_links(&handed, &instance))
        .await
        .map_err(|e| e.to_string())??;
    Ok(folder)
}

/// The most folders the server takes for an instance's projects (`linksOf` in the editor service).
const TEAM_LINKS_MAX: usize = 200;
/// The largest project id the server reads (`Number.MAX_SAFE_INTEGER`).
const TEAM_PROJECT_ID_MAX: u64 = 9_007_199_254_740_991;

/// `links` with `folder` linked to team project `team_project_id` alone: a folder is one team project's, so the
/// other projects linked to it, compared by real path, lose it. Refuses an id the server would not read, and a link
/// past the number of folders the server takes.
fn linked_to_one_team_project(
    mut links: HashMap<String, String>,
    team_project_id: &str,
    folder: &str,
) -> Result<HashMap<String, String>, String> {
    let id = team_project_id.parse::<u64>().ok().filter(|id| (1..=TEAM_PROJECT_ID_MAX).contains(id));
    let Some(id) = id else {
        return Err("invalid project id".into());
    };
    let own = crate::runner::real_path(Path::new(folder));
    links.retain(|_, linked| crate::runner::real_path(Path::new(linked.as_str())) != own);
    links.insert(id.to_string(), folder.to_string());
    if links.len() > TEAM_LINKS_MAX {
        return Err(format!("at most {TEAM_LINKS_MAX} folders can be linked to a team instance's projects"));
    }
    Ok(links)
}

/// What the server answers the shell for a request after **Run**.
struct Launch {
    instance: String,
    token: String,
    project_id: String,
    /// The folder **Run** approved, which the run's folder must still be.
    folder: String,
    args: Vec<String>,
    /// The run variables and the environment the confirmation showed, checked again here, or why they cannot be set.
    settings: Result<crate::environments::RunSettings, String>,
}

fn launch_of(server: &ServerInfo, request_id: &str) -> Result<Launch, String> {
    let answer = local_call(
        server,
        "POST",
        &format!("/api/desktop/run-target/requests/{request_id}/launch"),
        Some(&json!({})),
    )?;
    let text = |name: &str| answer.get(name).and_then(|v| v.as_str()).map(str::to_string);
    let instance = text("instance")
        .filter(|url| valid_instance(url))
        .ok_or("no instance to run for")?;
    let token = text("token")
        .filter(|t| t.len() == 68 && t.starts_with("pdq_") && t[4..].bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or("no request token")?;
    let project_id = answer
        .get("projectId")
        .and_then(|v| v.as_u64())
        .map(|id| id.to_string())
        .ok_or("no project")?;
    let folder = text("folder").filter(|f| !f.is_empty()).ok_or("no folder")?;
    let args = answer
        .get("args")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect::<Vec<_>>()
        })
        .ok_or("no command")?;
    let settings = crate::environments::checked_settings(&answer);
    Ok(Launch {
        instance,
        token,
        project_id,
        folder,
        args,
        settings,
    })
}

/// Tell the server a requested run started, or why it could not.
fn tell_started(server: &ServerInfo, request_id: &str, error: Option<&str>) {
    let body = match error {
        Some(error) => json!({ "error": error }),
        None => json!({}),
    };
    let _ = local_call(
        server,
        "POST",
        &format!("/api/desktop/run-target/requests/{request_id}/started"),
        Some(&body),
    );
}

/// Start the run of a request after **Run** in the window: the command and the
/// request token come from the server, the folder from this machine's links.
/// Returns the run id, whose output arrives as `piwi:local-run` events; `None`
/// when the requester stopped the request before its run started.
#[tauri::command]
pub async fn desktop_run_requested_tests(app: AppHandle, request_id: String) -> Result<Option<u32>, String> {
    if !valid_request_id(&request_id) {
        return Err("invalid request id".into());
    }
    let server = server_info(&app).ok_or("the local server is not running")?;
    let asked = request_id.clone();
    let launch_server = ServerInfo {
        port: server.port,
        token: server.token.clone(),
    };
    if let Some(runs) = app.try_state::<RequestedRuns>() {
        runs.hold(&request_id)?;
    }
    let forget = |app: &AppHandle, request_id: &str| {
        if let Some(runs) = app.try_state::<RequestedRuns>() {
            runs.0.lock().unwrap().remove(request_id);
        }
    };
    let launch = match tauri::async_runtime::spawn_blocking(move || launch_of(&launch_server, &asked))
        .await
        .map_err(|e| e.to_string())
        .and_then(|launched| launched)
    {
        Ok(launch) => launch,
        Err(e) => {
            forget(&app, &request_id);
            tell_started(&server, &request_id, Some(&e));
            return Err(e);
        }
    };

    // A protected environment's run is limited to the tests carrying one of its required tags, beside the setup and
    // teardown projects they depend on, whatever the command approved.
    let settings_and_args = launch.settings.clone().and_then(|settings| {
        let args = settings.args(launch.args.clone())?;
        Ok((settings, args))
    });
    let (settings, args) = match settings_and_args {
        Ok(found) => found,
        Err(e) => {
            forget(&app, &request_id);
            tell_started(&server, &request_id, Some(&e));
            return Err(e);
        }
    };
    let prepared = prepare(&app, &launch);
    let (folder, cli, dir, token_file) = match prepared {
        Ok(prepared) => prepared,
        Err(e) => {
            forget(&app, &request_id);
            tell_started(&server, &request_id, Some(&e));
            return Err(e);
        }
    };

    // One requested run at a time in a folder; a stop that came while the run was being prepared ends it before
    // anything runs.
    let held = match app.try_state::<RequestedRuns>() {
        Some(runs) => runs.hold_folder(&request_id, &folder, &dir),
        None => Ok(false),
    };
    let stopped_early = match held {
        Ok(stop) => stop,
        Err(e) => {
            forget(&app, &request_id);
            let _ = std::fs::remove_dir_all(&dir);
            tell_started(&server, &request_id, Some(&e));
            return Err(e);
        }
    };
    if stopped_early {
        let _ = std::fs::remove_dir_all(&dir);
        if let Some(runs) = app.try_state::<RequestedRuns>() {
            runs.end(&request_id, None, true);
            if let Err(e) = tell_ended(&server, &runs, &request_id, None, true) {
                log(&app, &format!("could not tell the server a requested run ended: {e}"));
            }
        }
        return Ok(None);
    }

    let envs = vec![
        ("PIWI_DESKTOP_APP", "off".to_string()),
        ("PIWI_REQUEST_TOKEN_FILE", token_file.to_string_lossy().to_string()),
        ("PIWI_REQUEST_INSTANCE", launch.instance.clone()),
    ];
    let ended_app = app.clone();
    let ended_request = request_id.clone();
    let ended_dir = dir.clone();
    // The run's end stays held until the server took it, so a quit in between still sends it (`end_all`), and
    // only the quit sends an end once it began.
    let spawned = crate::runner::spawn_tests(&app, &folder, &cli, args, settings.envs(), envs, move |code, stopped| {
        let _ = std::fs::remove_dir_all(&ended_dir);
        let Some(runs) = ended_app.try_state::<RequestedRuns>() else {
            return;
        };
        runs.end(&ended_request, code, stopped);
        if runs.quitting() {
            return;
        }
        let app = ended_app.clone();
        std::thread::spawn(move || {
            let (Some(server), Some(runs)) = (server_info(&app), app.try_state::<RequestedRuns>()) else {
                return;
            };
            if let Err(e) = tell_ended(&server, &runs, &ended_request, code, stopped) {
                log(&app, &format!("could not tell the server a requested run ended: {e}"));
            }
        });
    })
    .await;
    match spawned {
        Ok(id) => {
            let stop_now = app.try_state::<RequestedRuns>().is_some_and(|runs| {
                let mut runs = runs.0.lock().unwrap();
                match runs.get_mut(&request_id) {
                    Some(held) if held.ended.is_none() => {
                        held.run = Some(id);
                        held.stop
                    }
                    // It already ended.
                    _ => false,
                }
            });
            // Before the window hears the id, so the `stopping` event comes first.
            if stop_now {
                crate::runner::stop_local_run(&app, id, true);
            }
            std::thread::spawn(move || tell_started(&server, &request_id, None));
            Ok(Some(id))
        }
        Err(e) => {
            forget(&app, &request_id);
            let _ = std::fs::remove_dir_all(&dir);
            tell_started(&server, &request_id, Some(&e));
            Err(e)
        }
    }
}

/// The folder of a launch from `connected`, the instance the app is connected
/// to, checked against the folders linked for its projects.
fn launch_folder(launch: &Launch, connected: Option<&str>, links: &HashMap<String, String>) -> Result<PathBuf, String> {
    if connected != Some(launch.instance.as_str()) {
        return Err("the request is not from the connected instance".into());
    }
    if launch.args.is_empty() {
        return Err("the request names no test to run".into());
    }
    crate::runner::validate_args(&launch.args)?;
    if !args_within_cap(&launch.args) {
        return Err(format!(
            "the command is longer than {REQUEST_ARGS_MAX_CHARS} characters: ask for fewer tests"
        ));
    }
    let linked = links.get(&launch.project_id).ok_or("no folder is linked to this project")?;
    if *linked != launch.folder {
        return Err("the folder linked to this project changed since Run: answer the request again".into());
    }
    let folder = PathBuf::from(linked);
    if !folder.is_dir() {
        return Err("the linked folder no longer exists: pick it again".into());
    }
    Ok(crate::runner::real_path(&folder))
}

/// The folder, its Playwright, and the token file of a launch, checked.
fn prepare(app: &AppHandle, launch: &Launch) -> Result<(PathBuf, PathBuf, PathBuf, PathBuf), String> {
    let folder = launch_folder(launch, connected_instance(app).as_deref(), &links_of(app, &launch.instance))?;
    if app.try_state::<crate::runner::LocalRuns>().is_some_and(|runs| runs.runs_in(&folder)) {
        return Err(FOLDER_BUSY.into());
    }
    let cli = crate::runner::resolve_playwright_cli(&folder)
        .ok_or("no Playwright installation found in the linked folder: run your package manager's install first")?;
    let dir = crate::repro::private_run_dir(REQUEST_DIR_PREFIX).map_err(|e| e.to_string())?;
    let token_file = dir.join("request-token");
    if let Err(e) = crate::private_fs::write_private(&token_file, launch.token.as_bytes()) {
        let _ = std::fs::remove_dir_all(&dir);
        return Err(e.to_string());
    }
    Ok((folder, cli, dir, token_file))
}

/// The requester stopped a request from the dashboard: stop the run it started,
/// gracefully, so a stop that goes on is never turned into a kill.
pub(crate) fn stop_requested_run(app: &AppHandle, request_id: &str) {
    if !valid_request_id(request_id) {
        return;
    }
    if let Some(run_id) = app.try_state::<RequestedRuns>().and_then(|runs| runs.stop(request_id)) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { crate::runner::stop_local_run(&app, run_id, true) });
    }
}

/// A command of the server on the shell's notification stream.
#[derive(Debug, PartialEq)]
enum ServerCommand {
    /// Stop the run a request started; the id is checked where it is used.
    StopRun(String),
    /// The instance revoked the key it gave the connected app.
    KeyRevoked(String),
}

/// The command `data` carries, or `None` when it is a notification to show.
/// A command with a value that does not pass is read all the same, so it is
/// never shown as a notification.
fn server_command(data: &str) -> Option<ServerCommand> {
    let value = serde_json::from_str::<serde_json::Value>(data).ok()?;
    let text = |name: &str| value.get(name).and_then(|v| v.as_str()).unwrap_or_default().to_string();
    match value.get("type")?.as_str()? {
        "requested-run-stop" => Some(ServerCommand::StopRun(text("requestId"))),
        "key-revoked" => Some(ServerCommand::KeyRevoked(text("instance"))),
        _ => None,
    }
}

/// A command of the server on the shell's notification stream: `true` when
/// `data` was one, which then is no notification to show.
pub(crate) fn take_server_command(app: &AppHandle, data: &str) -> bool {
    match server_command(data) {
        Some(ServerCommand::StopRun(id)) => stop_requested_run(app, &id),
        Some(ServerCommand::KeyRevoked(instance)) if valid_instance(&instance) => key_revoked(app, &instance),
        Some(ServerCommand::KeyRevoked(_)) => {}
        None => return false,
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_id_is_32_lowercase_hex_digits() {
        assert!(valid_request_id(&"a1".repeat(16)));
        assert!(!valid_request_id(&"A1".repeat(16)));
        assert!(!valid_request_id("../../etc/passwd"));
        assert!(!valid_request_id(&"a".repeat(31)));
    }

    #[test]
    fn the_server_tells_the_shell_to_stop_a_run_or_to_forget_a_key() {
        let id = "a1".repeat(16);
        assert_eq!(
            server_command(&format!(r#"{{"type":"requested-run-stop","requestId":"{id}"}}"#)),
            Some(ServerCommand::StopRun(id))
        );
        assert_eq!(
            server_command(r#"{"type":"key-revoked","instance":"https://piwi.example.com"}"#),
            Some(ServerCommand::KeyRevoked("https://piwi.example.com".into()))
        );
        assert_eq!(server_command(r#"{"type":"key-revoked"}"#), Some(ServerCommand::KeyRevoked(String::new())));
        assert_eq!(server_command(r#"{"type":"notification","title":"x"}"#), None);
        assert_eq!(server_command("not json"), None);
    }

    #[test]
    fn an_instance_is_an_http_url_with_no_space() {
        assert!(valid_instance("https://piwi.example.com"));
        assert!(valid_instance("http://localhost:7494/team"));
        assert!(!valid_instance("file:///etc"));
        assert!(!valid_instance("https://piwi.example.com\r\nHost: x"));
    }

    fn server_at(port: u16) -> ServerInfo {
        ServerInfo {
            port,
            token: "pd_abc".into(),
        }
    }

    #[test]
    fn every_post_and_put_says_it_is_json_with_a_body_or_without() {
        let body = serde_json::json!({ "a": 1 });
        let put = local_request(&server_at(1), "PUT", "/p", Some(&body));
        assert!(put.contains("\r\nContent-Type: application/json\r\n"), "{put}");
        assert!(put.contains("\r\nContent-Length: 7\r\n"), "{put}");
        assert!(put.ends_with("\r\n\r\n{\"a\":1}"), "{put}");
        let bodiless = local_request(&server_at(1), "POST", "/p", None);
        assert!(bodiless.contains("\r\nContent-Type: application/json\r\n"), "{bodiless}");
        assert!(bodiless.contains("\r\nContent-Length: 0\r\n"), "{bodiless}");
        for method in ["GET", "DELETE"] {
            let request = local_request(&server_at(1), method, "/p", None);
            assert!(!request.to_ascii_lowercase().contains("content-type"), "{request}");
        }
    }

    /// A server on a free port that answers the requests of one connection with `answer(request, port)`;
    /// the requests it saw.
    fn serve_requests(
        requests_to_answer: usize,
        answer: impl Fn(&str, u16) -> String + Send + 'static,
    ) -> (u16, std::thread::JoinHandle<Vec<String>>) {
        use std::io::Write;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = std::thread::spawn(move || {
            let mut requests = Vec::new();
            let (mut stream, _) = listener.accept().unwrap();
            for _ in 0..requests_to_answer {
                let request = crate::tests::read_request_from(&mut stream);
                stream.write_all(answer(&request, port).as_bytes()).unwrap();
                requests.push(request);
            }
            requests
        });
        (port, seen)
    }

    #[test]
    fn the_token_goes_only_to_a_server_that_proves_it_holds_it() {
        // A process that took the port answers the probe without a proof.
        let (port, seen) = serve_requests(1, |_, _| "HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}".to_string());
        let error = local_call(&server_at(port), "POST", "/api/desktop/run-target/key", None).unwrap_err();
        assert_eq!(error, "the local server is not answering");
        let requests = seen.join().unwrap();
        assert_eq!(requests.len(), 1, "only the probe: {requests:?}");
        assert!(!requests[0].to_ascii_lowercase().contains("x-piwi-token"), "{requests:?}");
    }

    #[test]
    fn a_server_that_proves_it_holds_the_token_is_called() {
        let (port, seen) = serve_requests(2, |request, port| {
            if let Some(challenge) = request
                .lines()
                .find_map(|line| line.strip_prefix("x-piwi-desktop-challenge: "))
            {
                let proof = crate::proof_of("pd_abc", port, challenge);
                return format!("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nx-piwi-desktop-proof: {proof}\r\n\r\n{{}}");
            }
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n{\"ok\":true}".to_string()
        });
        let answer = local_call(&server_at(port), "POST", "/api/desktop/run-target/key", None).unwrap();
        assert_eq!(answer, serde_json::json!({ "ok": true }));
        let requests = seen.join().unwrap();
        assert!(requests[1].starts_with("POST /api/desktop/run-target/key HTTP/1.0\r\n"), "{requests:?}");
        assert!(requests[1].contains("\r\nx-piwi-token: pd_abc\r\n"), "{requests:?}");
    }

    /// A fresh folder in the temp dir for one test, removed when it ends.
    struct TempRoot(PathBuf);

    impl TempRoot {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir().join(format!("piwi-request-test-{label}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn quitting_ends_every_held_request_and_removes_its_folder() {
        let root = TempRoot::new("quit");
        let running = root.0.join("piwi-request-running");
        let ended = root.0.join("piwi-request-ended");
        for dir in [&running, &ended] {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join("request-token"), "pdq_").unwrap();
        }
        let runs = RequestedRuns::default();
        {
            let mut held = runs.0.lock().unwrap();
            let run = |dir: &PathBuf, ended| RequestedRun {
                run: Some(1),
                stop: false,
                folder: None,
                dir: Some(dir.clone()),
                ended,
            };
            held.insert("a".into(), run(&running, None));
            held.insert("b".into(), run(&ended, Some((Some(1), false))));
            held.insert("c".into(), RequestedRun::default());
        }

        let mut told = Vec::new();
        runs.end_all(|id, code, stopped| told.push((id.to_string(), code, stopped)));
        told.sort();

        assert_eq!(
            told,
            vec![
                ("a".to_string(), None, true),
                ("b".to_string(), Some(1), false),
                ("c".to_string(), None, true),
            ]
        );
        assert!(!running.exists());
        assert!(!ended.exists());
        assert!(runs.0.lock().unwrap().is_empty());
        let mut again = 0;
        runs.end_all(|_, _, _| again += 1);
        assert_eq!(again, 0);
    }

    #[test]
    fn no_requested_run_is_held_once_the_app_quits() {
        let runs = RequestedRuns::default();
        assert_eq!(runs.hold("a"), Ok(()));
        assert_eq!(runs.hold("a"), Err("this request is already starting or running".to_string()));
        assert_eq!(runs.hold("b"), Ok(()));
        runs.quit();
        assert_eq!(runs.hold("c"), Err(QUITTING.to_string()));
        let shop = Path::new("/work/shop");
        assert_eq!(runs.hold_folder("a", shop, Path::new("/tmp/a")), Err(QUITTING.to_string()));
        runs.end_all(|_, _, _| {});
        assert_eq!(runs.hold_folder("b", shop, Path::new("/tmp/b")), Err(QUITTING.to_string()));
        assert!(runs.0.lock().unwrap().is_empty(), "nothing held again after the quit ended them");

        let drained = RequestedRuns::default();
        drained.hold("a").unwrap();
        drained.end_all(|_, _, _| {});
        assert_eq!(drained.hold_folder("a", shop, Path::new("/tmp/a")), Err(QUITTING.to_string()));
        assert!(drained.0.lock().unwrap().is_empty(), "a request the quit ended is not held again");
    }

    #[test]
    fn the_quit_waits_for_the_server_at_most_its_deadline_in_all() {
        let (told, seen) = std::sync::mpsc::channel();
        let posts: Vec<Box<dyn FnOnce() + Send>> = (0..3)
            .map(|i| {
                let told = told.clone();
                Box::new(move || {
                    if i < 2 {
                        std::thread::sleep(Duration::from_secs(10));
                    }
                    let _ = told.send(i);
                }) as Box<dyn FnOnce() + Send>
            })
            .collect();
        let started = std::time::Instant::now();
        run_all_within(posts, Duration::from_millis(300));
        assert!(started.elapsed() < Duration::from_secs(2), "{:?}", started.elapsed());
        assert_eq!(seen.try_recv(), Ok(2), "a post that answers in time is made");

        let started = std::time::Instant::now();
        run_all_within(vec![|| {}, || {}], Duration::from_secs(5));
        assert!(started.elapsed() < Duration::from_secs(1), "no wait once every post is done");
    }

    #[test]
    fn the_sweep_removes_only_old_request_folders_no_run_holds() {
        let root = TempRoot::new("sweep");
        let make = |name: &str| {
            let dir = root.0.join(name);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("request-token"), "pdq_").unwrap();
            dir
        };
        let old = make("piwi-request-old");
        let held = make("piwi-request-held");
        let other = make("piwi-repro-old");
        let file = root.0.join("piwi-request-file");
        std::fs::write(&file, "").unwrap();
        let in_use = HashSet::from([held.clone()]);

        sweep_request_dirs(&root.0, "piwi-request-", Duration::from_secs(3600), &in_use);
        assert!(old.exists(), "a folder younger than the age is kept");

        sweep_request_dirs(&root.0, "piwi-request-", Duration::ZERO, &in_use);
        assert!(!old.exists());
        assert!(held.exists(), "a folder a run holds is kept");
        assert!(other.exists(), "another prefix is kept");
        assert!(file.exists(), "a file is kept");
    }

    #[cfg(unix)]
    #[test]
    fn the_sweep_does_not_follow_a_link() {
        let root = TempRoot::new("sweep-link");
        let target = root.0.join("target");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("keep"), "").unwrap();
        let link = root.0.join("piwi-request-link");
        std::os::unix::fs::symlink(&target, &link).unwrap();

        sweep_request_dirs(&root.0, "piwi-request-", Duration::ZERO, &HashSet::new());
        assert!(target.join("keep").exists());
        assert!(link.symlink_metadata().is_ok());
    }

    #[test]
    fn each_app_sweeps_only_its_own_request_folders() {
        let other = if cfg!(feature = "runner") {
            "piwi-request-"
        } else {
            "piwi-runner-request-"
        };
        assert!(!other.starts_with(REQUEST_DIR_PREFIX));
        assert!(!REQUEST_DIR_PREFIX.starts_with(other));
    }

    #[test]
    fn a_folder_holds_one_requested_run_at_a_time() {
        let runs = RequestedRuns::default();
        let (shop, admin) = (Path::new("/work/shop"), Path::new("/work/admin"));
        runs.0.lock().unwrap().insert("a".into(), RequestedRun::default());
        runs.0.lock().unwrap().insert("b".into(), RequestedRun::default());
        assert_eq!(runs.hold_folder("a", shop, Path::new("/tmp/a")), Ok(false));
        assert_eq!(runs.hold_folder("b", shop, Path::new("/tmp/b")), Err(FOLDER_BUSY.to_string()));
        assert_eq!(runs.hold_folder("b", admin, Path::new("/tmp/b")), Ok(false));
        assert_eq!(runs.hold_folder("a", shop, Path::new("/tmp/a")), Ok(false), "its own folder again");

        runs.0.lock().unwrap().remove("a");
        runs.0.lock().unwrap().insert("c".into(), RequestedRun { stop: true, ..Default::default() });
        assert_eq!(runs.hold_folder("c", shop, Path::new("/tmp/c")), Ok(true), "a stop that came meanwhile");
        assert_eq!(runs.dirs(), HashSet::from([PathBuf::from("/tmp/b"), PathBuf::from("/tmp/c")]));
    }

    #[test]
    fn the_server_is_told_every_request_held_starting_or_running() {
        let runs = RequestedRuns::default();
        assert!(runs.ids().is_empty());
        runs.0.lock().unwrap().insert("b".into(), RequestedRun { run: Some(4), ..Default::default() });
        runs.0.lock().unwrap().insert("a".into(), RequestedRun::default());
        runs.0.lock().unwrap().insert("c".into(), RequestedRun { run: Some(5), ..Default::default() });
        runs.end("c", Some(1), false);
        assert_eq!(runs.ids(), ["a", "b"]);
        assert_eq!(runs.outcomes(), [("c".to_string(), Some(1), false)]);
        assert_eq!(outcomes_json(&runs), [serde_json::json!({ "id": "c", "code": 1, "stopped": false })]);
    }

    /// A server that proves it holds the token, then answers `status` and `body`.
    fn answering(status: &'static str, body: &'static str) -> (u16, std::thread::JoinHandle<Vec<String>>) {
        serve_requests(2, move |request, port| {
            if let Some(challenge) = request
                .lines()
                .find_map(|line| line.strip_prefix("x-piwi-desktop-challenge: "))
            {
                let proof = crate::proof_of("pd_abc", port, challenge);
                return format!("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nx-piwi-desktop-proof: {proof}\r\n\r\n{{}}");
            }
            format!("HTTP/1.1 {status}\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n{body}")
        })
    }

    fn ended_run(folder: &str) -> RequestedRuns {
        let runs = RequestedRuns::default();
        let held = RequestedRun {
            run: Some(4),
            folder: Some(PathBuf::from(folder)),
            dir: Some(PathBuf::from("/tmp/a")),
            ..Default::default()
        };
        runs.0.lock().unwrap().insert("a".into(), held);
        runs.end("a", Some(0), false);
        runs
    }

    #[test]
    fn a_run_s_end_stays_held_until_the_server_takes_it() {
        for refusal in ["500 Internal Server Error", "404 Not Found"] {
            let runs = ended_run("/work/shop");
            let (port, seen) = answering(refusal, r#"{"message":"no"}"#);
            assert!(tell_ended(&server_at(port), &runs, "a", Some(0), false).is_err());
            seen.join().unwrap();
            assert_eq!(runs.outcomes(), [("a".to_string(), Some(0), false)], "kept after a {refusal}");
            assert!(runs.ids().is_empty(), "an ended run is not running");
            assert!(runs.dirs().is_empty());
            assert_eq!(runs.stop("a"), None);
            assert!(!runs.0.lock().unwrap()["a"].stop);
            runs.hold("b").unwrap();
            let free = runs.hold_folder("b", Path::new("/work/shop"), Path::new("/tmp/b"));
            assert_eq!(free, Ok(false), "its folder is free");
        }

        let runs = ended_run("/work/shop");
        let (port, seen) = answering("200 OK", r#"{"ok":true}"#);
        assert_eq!(tell_ended(&server_at(port), &runs, "a", Some(0), false), Ok(()));
        let requests = seen.join().unwrap();
        assert!(requests[1].starts_with("POST /api/desktop/run-target/requests/a/ended HTTP/1.0\r\n"), "{requests:?}");
        assert!(requests[1].ends_with(r#"{"code":0,"stopped":false}"#), "{requests:?}");
        assert!(runs.0.lock().unwrap().is_empty());
    }

    #[test]
    fn the_server_names_back_the_ends_it_took_with_the_key() {
        let runs = ended_run("/work/shop");
        runs.0.lock().unwrap().insert("b".into(), RequestedRun::default());
        runs.0.lock().unwrap().insert("c".into(), RequestedRun::default());
        runs.end("c", None, true);
        runs.told_ended_in(&serde_json::json!({ "ok": true, "ended": ["a", "b", 7] }));
        assert_eq!(runs.ids(), ["b"], "a run still going stays");
        assert_eq!(runs.outcomes(), [("c".to_string(), None, true)], "an end the server did not take stays");
        runs.told_ended_in(&serde_json::json!({ "ok": true }));
        assert_eq!(runs.outcomes().len(), 1);
    }

    #[test]
    fn a_requested_run_s_arguments_stay_within_the_cap() {
        let args = |len: usize| vec!["a".repeat(len)];
        assert!(args_within_cap(&args(REQUEST_ARGS_MAX_CHARS - 1)));
        assert!(!args_within_cap(&args(REQUEST_ARGS_MAX_CHARS)));
        assert!(!args_within_cap(&vec!["".to_string(); REQUEST_ARGS_MAX_CHARS + 1]));
        // Counted as the editor counts a JavaScript string: an emoji is two.
        assert!(!args_within_cap(&["😀".repeat(REQUEST_ARGS_MAX_CHARS / 2)]));
        assert!(args_within_cap(&["é".repeat(REQUEST_ARGS_MAX_CHARS - 1)]));
    }

    fn launch(folder: &Path, args: &[&str]) -> Launch {
        Launch {
            instance: "https://piwi.example.com".into(),
            token: format!("pdq_{}", "c".repeat(64)),
            project_id: "3".into(),
            folder: folder.to_string_lossy().to_string(),
            args: args.iter().map(|a| a.to_string()).collect(),
            settings: Ok(Default::default()),
        }
    }

    #[test]
    fn a_launch_runs_only_in_the_folder_linked_to_its_project_on_the_connected_instance() {
        let root = TempRoot::new("launch");
        let shop = root.0.join("shop");
        std::fs::create_dir_all(&shop).unwrap();
        let connected = Some("https://piwi.example.com");
        let linked = HashMap::from([("3".to_string(), shop.to_string_lossy().to_string())]);
        let ok = launch(&shop, &["tests/cart.spec.ts:3"]);
        let real = launch_folder(&ok, connected, &linked).unwrap();
        assert_eq!(std::fs::canonicalize(&real).unwrap(), std::fs::canonicalize(&shop).unwrap());
        assert!(!real.to_string_lossy().starts_with(r"\\?\"), "{real:?}");

        let refused = |launch: &Launch, connected: Option<&str>, links: &HashMap<String, String>| {
            launch_folder(launch, connected, links).unwrap_err()
        };
        assert_eq!(refused(&ok, None, &linked), "the request is not from the connected instance");
        assert_eq!(
            refused(&ok, Some("https://other.example.com"), &linked),
            "the request is not from the connected instance"
        );
        assert_eq!(refused(&launch(&shop, &[]), connected, &linked), "the request names no test to run");
        assert_eq!(
            refused(&launch(&shop, &["--config=/tmp/x.ts"]), connected, &linked),
            "flag not allowed: --config"
        );
        assert_eq!(refused(&ok, connected, &HashMap::new()), "no folder is linked to this project");
        let elsewhere = HashMap::from([("3".to_string(), root.0.join("admin").to_string_lossy().to_string())]);
        assert_eq!(
            refused(&ok, connected, &elsewhere),
            "the folder linked to this project changed since Run: answer the request again"
        );
        let gone = root.0.join("gone");
        let linked_gone = HashMap::from([("3".to_string(), gone.to_string_lossy().to_string())]);
        assert_eq!(
            refused(&launch(&gone, &["tests/cart.spec.ts:3"]), connected, &linked_gone),
            "the linked folder no longer exists: pick it again"
        );
    }

    #[test]
    fn a_folder_s_team_project_is_the_lowest_linked_to_it() {
        let root = TempRoot::new("team");
        let shop = root.0.join("shop");
        let admin = root.0.join("admin");
        std::fs::create_dir_all(&shop).unwrap();
        std::fs::create_dir_all(&admin).unwrap();
        let path = |p: &Path| p.to_string_lossy().to_string();
        let links = HashMap::from([
            ("12".to_string(), path(&shop)),
            ("4".to_string(), path(&shop.join("."))),
            ("2".to_string(), path(&admin)),
            ("x".to_string(), path(&shop)),
        ]);
        assert_eq!(team_project_in(&links, &shop), Some(4));
        assert_eq!(team_project_in(&links, &admin), Some(2));
        assert_eq!(team_project_in(&links, &root.0.join("blog")), None);
        assert_eq!(team_project_in(&HashMap::new(), &shop), None);
    }

    #[test]
    fn a_folder_linked_to_a_team_project_is_that_project_s_alone() {
        let root = TempRoot::new("team-link");
        let shop = root.0.join("shop");
        let admin = root.0.join("admin");
        std::fs::create_dir_all(&shop).unwrap();
        std::fs::create_dir_all(&admin).unwrap();
        let path = |p: &Path| p.to_string_lossy().to_string();
        let links = HashMap::from([
            ("7".to_string(), path(&shop)),
            ("4".to_string(), path(&shop.join("."))),
            ("2".to_string(), path(&admin)),
        ]);
        let linked = linked_to_one_team_project(links.clone(), "9", &path(&shop)).unwrap();
        assert_eq!(linked.len(), 2);
        assert_eq!(team_project_in(&linked, &shop), Some(9));
        assert_eq!(team_project_in(&linked, &admin), Some(2));
        for id in ["0", "00", "9007199254740992", "18446744073709551616", "x"] {
            assert!(linked_to_one_team_project(links.clone(), id, &path(&shop)).is_err(), "{id}");
        }
        let full: HashMap<String, String> =
            (1..=TEAM_LINKS_MAX).map(|id| (id.to_string(), path(&root.0.join(id.to_string())))).collect();
        assert!(linked_to_one_team_project(full.clone(), "1", &path(&shop)).is_ok());
        assert!(linked_to_one_team_project(full, "999", &path(&shop)).is_err());
    }

    #[test]
    fn a_launch_applies_the_environment_it_names() {
        let settings = crate::environments::checked_settings(&json!({
            "runVariables": [{ "name": "TEST_ENV", "value": "production" }],
            "environment": { "id": 4, "key": "production", "name": "Production", "protected": true, "requiredTags": ["@smoke"], "envFile": null },
        }))
        .unwrap();
        assert_eq!(
            settings.envs().last().unwrap(),
            &("PIWI_ENVIRONMENT".to_string(), "production".to_string())
        );
        assert_eq!(settings.args(Vec::new()).unwrap().len(), 1);
        let none = crate::environments::checked_settings(&json!({ "runVariables": [] })).unwrap();
        assert!(none.envs().is_empty() && none.args(Vec::new()).unwrap().is_empty());
        let refused = json!({ "runVariables": [], "environment": { "id": 4, "key": "production", "name": "Production", "protected": true, "requiredTags": [] } });
        assert!(crate::environments::checked_settings(&refused).is_err());
    }

    #[test]
    fn a_stop_marks_a_held_request_and_answers_its_run() {
        let runs = RequestedRuns::default();
        assert_eq!(runs.stop("unknown"), None);
        assert!(runs.0.lock().unwrap().is_empty(), "a stop for a request not held holds nothing");

        runs.0.lock().unwrap().insert("starting".into(), RequestedRun::default());
        runs.0.lock().unwrap().insert("running".into(), RequestedRun { run: Some(7), ..Default::default() });
        assert_eq!(runs.stop("starting"), None);
        assert_eq!(runs.stop("running"), Some(7));
        let held = runs.0.lock().unwrap();
        assert!(held["starting"].stop, "its run is stopped once it has an id");
        assert!(held["running"].stop);
    }

    #[test]
    fn a_command_with_a_value_that_does_not_pass_is_never_shown() {
        assert_eq!(
            server_command(r#"{"type":"requested-run-stop","requestId":"../../etc"}"#),
            Some(ServerCommand::StopRun("../../etc".into()))
        );
        assert_eq!(
            server_command(r#"{"type":"requested-run-stop"}"#),
            Some(ServerCommand::StopRun(String::new()))
        );
        assert_eq!(
            server_command(r#"{"type":"key-revoked","instance":"file:///etc"}"#),
            Some(ServerCommand::KeyRevoked("file:///etc".into()))
        );
        assert_eq!(server_command(r#"{"title":"no type"}"#), None);
        assert_eq!(server_command(r#"{"type":7}"#), None);
    }

    #[test]
    fn each_app_keeps_its_keys_under_its_own_keychain_service() {
        assert_ne!(DESKTOP_KEYCHAIN_SERVICE, RUNNER_KEYCHAIN_SERVICE);
        let own = if cfg!(feature = "runner") {
            RUNNER_KEYCHAIN_SERVICE
        } else {
            DESKTOP_KEYCHAIN_SERVICE
        };
        assert_eq!(KEYCHAIN_SERVICE, own);
    }
}

/// The keychain on Linux against a real Secret Service provider (GNOME Keyring, KWallet, KeePassXC). Skipped unless
/// `PIWI_SECRET_SERVICE_TEST` is set, since `cargo test` runs on machines with none: CI sets it after starting
/// `gnome-keyring-daemon` headless in a D-Bus session (`reusable-e2e-desktop.yml`). With
/// `PIWI_SECRET_SERVICE_LEAVE` also set, the key stays for [`keychain_tests::reads_the_key_kept_before`] to read in
/// another session, after the provider restarted.
#[cfg(all(test, target_os = "linux"))]
mod keychain_tests {
    use super::{keychain, DESKTOP_KEYCHAIN_SERVICE, RUNNER_KEYCHAIN_SERVICE};

    const ENABLED: &str = "PIWI_SECRET_SERVICE_TEST";
    const LEAVE: &str = "PIWI_SECRET_SERVICE_LEAVE";
    /// The instance and the key the second process reads, and expects.
    const READ_INSTANCE: &str = "PIWI_KEYCHAIN_READ_INSTANCE";
    const READ_KEY: &str = "PIWI_KEYCHAIN_READ_KEY";
    /// The instance the test keeps a key for, one per app, and that key.
    const INSTANCE: &str = "https://keychain-test.piwi.invalid";
    const KEY: &str = if cfg!(feature = "runner") { "pd_runner_keychain_test" } else { "pd_desktop_keychain_test" };

    /// The service the other app keeps its key under.
    const OTHER_SERVICE: &str = if cfg!(feature = "runner") { DESKTOP_KEYCHAIN_SERVICE } else { RUNNER_KEYCHAIN_SERVICE };

    fn enabled() -> bool {
        std::env::var_os(ENABLED).is_some()
    }

    /// This test binary, run again for the one test that reads `instance`'s key and expects `key`.
    fn read_in_another_process(instance: &str, key: &str) -> std::process::Output {
        std::process::Command::new(std::env::current_exe().expect("the test binary"))
            .args(["--exact", "run_target::keychain_tests::reads_the_key_kept_before", "--nocapture"])
            .env(READ_INSTANCE, instance)
            .env(READ_KEY, key)
            .output()
            .expect("the test binary runs")
    }

    #[test]
    fn keeps_a_key_that_reads_back_and_that_another_process_reads() {
        if !enabled() {
            return;
        }
        keychain::forget(INSTANCE).expect("a key from an earlier run is removed");
        assert_eq!(keychain::read(INSTANCE).expect("the keychain answers"), None);

        keychain::keep(INSTANCE, KEY).expect("the keychain keeps the key");
        assert_eq!(keychain::read(INSTANCE).expect("the keychain answers").as_deref(), Some(KEY));
        // Kept again, the key replaces the one before it.
        keychain::keep(INSTANCE, KEY).expect("the keychain keeps the key again");
        assert_eq!(keychain::read(INSTANCE).expect("the keychain answers").as_deref(), Some(KEY));

        let read = read_in_another_process(INSTANCE, KEY);
        let said = String::from_utf8_lossy(&read.stdout);
        assert!(read.status.success(), "the other process read another key: {said}");
        assert!(said.contains("1 passed"), "the other process ran no read: {said}");

        // The other app's service never holds this app's key.
        let other = keyring::Entry::new(OTHER_SERVICE, INSTANCE).expect("an entry of the other app");
        match other.get_password() {
            Err(keyring::Error::NoEntry) => {}
            Ok(key) => assert_ne!(key, KEY, "the other app's service holds this app's key"),
            Err(error) => panic!("the other app's service does not answer: {error}"),
        }

        if std::env::var_os(LEAVE).is_some() {
            return;
        }
        keychain::forget(INSTANCE).expect("the keychain removes the key");
        assert_eq!(keychain::read(INSTANCE).expect("the keychain answers"), None);
        keychain::forget(INSTANCE).expect("removing a key that is gone is no error");
    }

    /// Run by [`read_in_another_process`], and by CI in a new session once the provider restarted: reads the key
    /// for the instance `PIWI_KEYCHAIN_READ_INSTANCE` names, which must be the one `PIWI_KEYCHAIN_READ_KEY` names.
    /// Nothing without them.
    #[test]
    fn reads_the_key_kept_before() {
        let (Some(instance), Some(key)) = (std::env::var_os(READ_INSTANCE), std::env::var_os(READ_KEY)) else {
            return;
        };
        let read = keychain::read(&instance.to_string_lossy()).expect("the keychain answers");
        assert_eq!(read.as_deref(), Some(&*key.to_string_lossy()));
    }
}

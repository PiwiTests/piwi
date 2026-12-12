// Local test execution for linked project folders.
//
// A Piwi project can be linked to a folder on this machine — the checkout that
// produces its test runs. The link is what makes "run these tests locally"
// possible: the shell resolves that folder's own Playwright installation and
// executes it with the bundled Node sidecar, streaming output back to the
// dashboard webview as events. Results reach the dashboard the same way any
// local run does: the project's Playwright config already reports to Piwi, and
// the reporter discovers this app via `~/.piwi/desktop.json`.
//
// Links live in the shell's own store (`settings.json`), not the server
// database — a folder path is a fact about this machine, not about the project.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::json;
use tauri::{AppHandle, Emitter as _, Manager as _};
use tauri_plugin_dialog::DialogExt as _;
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt as _;
use tauri_plugin_store::StoreExt as _;

use crate::inspect::{local_archive, LocalArchive};
use crate::{node_path, STORE_FILE};

/// Store key holding the `{ project id → link record }` map.
const PROJECT_LINKS_KEY: &str = "projectLinks";

/// Event channel every local run reports on; the payload carries the run id so
/// the webview can tell concurrent runs apart.
pub(crate) const RUN_EVENT: &str = "piwi:local-run";

/// The color settings of every process whose output goes to the window's run
/// console, which renders ANSI colors: colors on, as Playwright sets them in
/// its workers and its web server, and `NO_COLOR` empty, which every tool
/// reads as unset, over one inherited from the user's environment: Node prints
/// a warning in each process that has both set.
pub(crate) const COLOR_ENV: [(&str, &str); 2] = [("FORCE_COLOR", "1"), ("NO_COLOR", "")];

/// How many ancestors of the linked folder to search for a `node_modules`
/// containing Playwright — covers monorepos with hoisted installs.
const MAX_NODE_MODULES_WALK: usize = 12;

/// `playwright test` flags the dashboard may pass. Anything else dash-like is
/// rejected, so the webview cannot redirect config, output or reporters. `-G`
/// is the run's own `--grep-invert`, kept in a protected environment's
/// ([`crate::environments::RunSettings::args`]); only the shell writes
/// `--grep-invert`.
const ALLOWED_FLAGS: [&str; 16] = [
    "--headed",
    "--debug",
    "--ui",
    "--trace",
    "--repeat-each",
    "--project",
    "--grep",
    "-G",
    "--workers",
    "--retries",
    "--max-failures",
    "-x",
    "--timeout",
    "--last-failed",
    "--shuffle",
    "--pass-with-no-tests",
];

/// The modes `--debug` takes (Playwright 1.63 and later).
const DEBUG_MODES: [&str; 2] = ["inspector", "cli"];

/// The child a reproduce/bisect job is running right now. A pid rather than a
/// handle so the same stop path reaches a Tauri sidecar child and a plain
/// `npm`/`git` child alike, together with the process tree each spawned.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct JobChild {
    pub pid: u32,
    /// A Node process (the test, or a browser install) that winds down on
    /// Ctrl+C; a git or package-manager step is killed at once.
    pub interruptible: bool,
}

/// A long-running reproduce/bisect job: its stop flag, the child currently
/// spawned (checkout / install / browser / test), and how to tear the
/// throwaway worktree down. The job owns the worktree for its life.
pub struct Job {
    pub stop: Arc<AtomicBool>,
    pub child: Arc<Mutex<Option<JobChild>>>,
    pub cleanup: crate::worktree::Cleanup,
    pub cleaned: Arc<std::sync::atomic::AtomicBool>,
}

/// How long the runs still going when the app quits get to wind down after a
/// Ctrl+C before their process trees are killed.
const QUIT_GRACE: std::time::Duration = std::time::Duration::from_secs(3);

/// Running local processes, keyed by run id so the webview can stop one. Plain
/// test runs live in `children`; reproduce/bisect drivers live in `jobs` because
/// they also own a worktree that must be removed when they stop or the app quits.
#[derive(Default)]
pub struct LocalRuns {
    next_id: AtomicU32,
    children: Mutex<HashMap<u32, CommandChild>>,
    /// Plain runs already asked to stop gracefully — a second stop kills them.
    stopping: Mutex<HashSet<u32>>,
    jobs: Mutex<HashMap<u32, Job>>,
    /// Reproduction specs written into a linked folder, by run id: removed when
    /// their run ends, or when the app quits.
    specs: Mutex<HashMap<u32, PathBuf>>,
    /// What each running run is, for the tray's Stop items (`run_label`).
    labels: Mutex<HashMap<u32, String>>,
    /// The linked folder each plain run is going in (`runs_in`).
    folders: Mutex<HashMap<u32, PathBuf>>,
    /// Set once the app quits (`kill_all`): every run that ends from then on
    /// was stopped.
    quitting: AtomicBool,
    /// The latest runs that ended, oldest first, each with its exit code
    /// (`note_exit`): a window that reloaded reads the end of a run it missed.
    ended: Mutex<VecDeque<EndedRun>>,
    /// The events that carry each running run's verdict, as the window was
    /// sent them (`keep_verdict`): they go with its end into `ended`.
    verdicts: Mutex<HashMap<u32, Vec<RunEventPayload>>>,
    /// The origin reference the window gave each plain run it started
    /// (`note_origin`), until its end leaves `ended`: a window that reloaded
    /// as a run's next step started finds that step by it.
    origins: Mutex<HashMap<u32, String>>,
}

/// How many ended runs [`LocalRuns`] remembers for a window that reloads.
const ENDED_KEPT: usize = 64;

/// A run that ended, with its exit code and the events that carried its
/// verdict ([`LocalRuns::note_exit`]).
#[derive(Clone, serde::Serialize)]
pub struct EndedRun {
    pub id: u32,
    pub code: Option<i32>,
    /// Whether it was stopped ([`LocalRuns::stopped`]), whoever asked.
    pub stopped: bool,
    /// What a repro spec recorded, a lab's report, a bisect's result: the
    /// events the window was sent, for one that missed them as it reloaded.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub events: Vec<RunEventPayload>,
}

/// The origin reference the window gave a plain run it started.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunOrigin {
    pub id: u32,
    pub origin_ref: String,
}

/// The shell's runs as a window that reloaded asks for them ([`desktop_local_runs`]).
#[derive(serde::Serialize)]
pub struct LocalRunsState {
    /// The runs still going, by id.
    pub running: Vec<u32>,
    /// The runs of `running` asked to stop, which wind down ([`LocalRuns::stopped`]).
    pub stopping: Vec<u32>,
    /// The latest runs that ended, with their exit codes and verdicts.
    pub ended: Vec<EndedRun>,
    /// The origin reference of each plain run the window started that is
    /// still going or among `ended`.
    pub origins: Vec<RunOrigin>,
}

/// The real path of `path`, as Windows writes it without the `\\?\` verbatim
/// prefix; `path` itself when it cannot be resolved.
pub(crate) fn real_path(path: &Path) -> PathBuf {
    dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// What a local run is, as the tray names it: `tests in shop`, `the bisect in
/// shop`, after the linked folder's name.
pub(crate) fn run_label(what: &str, folder: &Path) -> String {
    match folder.file_name() {
        Some(name) => format!("{what} in {}", name.to_string_lossy()),
        None => what.to_string(),
    }
}

impl LocalRuns {
    /// How many local processes are running — plain runs plus reproduce/bisect
    /// jobs. Each drops out of its map as soon as it finishes.
    pub fn active_count(&self) -> usize {
        self.children.lock().unwrap().len() + self.jobs.lock().unwrap().len()
    }

    /// Allocate the next run id.
    pub(crate) fn allocate_id(&self) -> u32 {
        self.next_id.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// The running runs, by id, each with its label (`run_label`).
    pub fn listed(&self) -> Vec<(u32, String)> {
        let mut ids: Vec<u32> = self.children.lock().unwrap().keys().copied().collect();
        ids.extend(self.jobs.lock().unwrap().keys().copied());
        ids.sort_unstable();
        ids.dedup();
        let labels = self.labels.lock().unwrap();
        ids.into_iter()
            .map(|id| (id, labels.get(&id).cloned().unwrap_or_else(|| "a local run".to_string())))
            .collect()
    }

    /// Whether run `id` was asked to stop, whoever asked (a plain run's stop,
    /// a job's stop flag), or goes on as the app quits.
    fn stopped(&self, id: u32) -> bool {
        self.quitting.load(Ordering::SeqCst)
            || self.stopping.lock().unwrap().contains(&id)
            || self.jobs.lock().unwrap().get(&id).is_some_and(|job| job.stop.load(Ordering::SeqCst))
    }

    /// Remember that run `id` ended with `code`, and whether it was stopped,
    /// before it leaves the running runs and its `exit` event goes to the
    /// window: a window that asks in between finds it among the ended ones.
    /// Answers whether it was stopped.
    pub(crate) fn note_exit(&self, id: u32, code: Option<i32>) -> bool {
        let stopped = self.stopped(id);
        let events = self.verdicts.lock().unwrap().remove(&id).unwrap_or_default();
        let mut dropped = Vec::new();
        {
            let mut ended = self.ended.lock().unwrap();
            ended.push_back(EndedRun { id, code, stopped, events });
            while ended.len() > ENDED_KEPT {
                if let Some(old) = ended.pop_front() {
                    dropped.push(old.id);
                }
            }
        }
        let mut origins = self.origins.lock().unwrap();
        for old in dropped {
            origins.remove(&old);
        }
        stopped
    }

    /// Keep an event that carries run `id`'s verdict, sent to the window as
    /// the run goes: it goes with the run's end ([`LocalRuns::note_exit`]).
    pub(crate) fn keep_verdict(&self, id: u32, event: RunEventPayload) {
        self.verdicts.lock().unwrap().entry(id).or_default().push(event);
    }

    /// Remember the origin reference the window gave plain run `id`.
    pub(crate) fn note_origin(&self, id: u32, origin_ref: String) {
        self.origins.lock().unwrap().insert(id, origin_ref);
    }

    /// The runs still going, then the latest that ended: read in that order,
    /// a run that ends meanwhile is in one list or both, never in neither.
    pub fn state(&self) -> LocalRunsState {
        let running: Vec<u32> = self.listed().into_iter().map(|(id, _)| id).collect();
        let stopping = running.iter().copied().filter(|&id| self.stopped(id)).collect();
        let ended = self.ended.lock().unwrap().iter().cloned().collect();
        let mut origins: Vec<RunOrigin> = self
            .origins
            .lock()
            .unwrap()
            .iter()
            .map(|(id, origin_ref)| RunOrigin {
                id: *id,
                origin_ref: origin_ref.clone(),
            })
            .collect();
        origins.sort_by_key(|origin| origin.id);
        LocalRunsState { running, stopping, ended, origins }
    }

    /// Name run `id` for the tray (`run_label`).
    pub(crate) fn label(&self, id: u32, label: String) {
        self.labels.lock().unwrap().insert(id, label);
    }

    /// Record the linked folder plain run `id` is going in.
    pub(crate) fn track_folder(&self, id: u32, folder: &Path) {
        self.folders.lock().unwrap().insert(id, folder.to_path_buf());
    }

    /// The linked folders the plain runs are going in, each once.
    pub(crate) fn folders(&self) -> Vec<PathBuf> {
        let mut folders: Vec<PathBuf> = self.folders.lock().unwrap().values().cloned().collect();
        folders.sort();
        folders.dedup();
        folders
    }

    /// Whether a plain run is going in `folder`, compared by real path.
    pub(crate) fn runs_in(&self, folder: &Path) -> bool {
        let folder = real_path(folder);
        self.folders.lock().unwrap().values().any(|other| real_path(other) == folder)
    }

    /// Register a reproduce/bisect job so it can be stopped and cleaned up.
    pub(crate) fn register_job(&self, id: u32, job: Job) {
        self.jobs.lock().unwrap().insert(id, job);
    }

    /// Remove a job from tracking once its driver has finished with it.
    pub(crate) fn drop_job(&self, id: u32) {
        self.jobs.lock().unwrap().remove(&id);
        self.labels.lock().unwrap().remove(&id);
        self.folders.lock().unwrap().remove(&id);
    }

    /// Record (or clear) the child currently running for a job, so a stop or
    /// app-quit reaches exactly what is live.
    pub(crate) fn set_job_child(&self, id: u32, child: Option<JobChild>) {
        if let Some(job) = self.jobs.lock().unwrap().get(&id) {
            *job.child.lock().unwrap() = child;
        }
    }

    /// Track a spawned run's process so it can be stopped like any local run.
    pub(crate) fn track_child(&self, id: u32, child: CommandChild) {
        self.children.lock().unwrap().insert(id, child);
    }

    /// Forget a run spawned outside this module once its process has exited.
    pub(crate) fn forget_child(&self, id: u32) {
        self.drop_child(id);
    }

    /// Record a reproduction spec run `id` wrote into a linked folder.
    pub(crate) fn track_spec(&self, id: u32, spec: PathBuf) {
        self.specs.lock().unwrap().insert(id, spec);
    }

    /// Remove run `id`'s reproduction spec, if it still has one.
    pub(crate) fn remove_spec(&self, id: u32) {
        if let Some(spec) = self.specs.lock().unwrap().remove(&id) {
            crate::repro::remove_spec(&spec);
        }
    }

    /// Forget plain run `id` once its process has exited, and answer whether
    /// it was stopped: asked to stop, or still going when the app quit.
    fn end_child(&self, id: u32) -> bool {
        let stopped = self.stopped(id);
        self.drop_child(id);
        stopped
    }

    /// Forget a plain run once its process has exited.
    fn drop_child(&self, id: u32) {
        self.children.lock().unwrap().remove(&id);
        self.stopping.lock().unwrap().remove(&id);
        self.labels.lock().unwrap().remove(&id);
        self.folders.lock().unwrap().remove(&id);
    }

    /// Kill a plain run's process tree now, if it is still running. It stays
    /// among the runs asked to stop until its exit is heard (`end_child`).
    fn kill_child(&self, id: u32) {
        let child = self.children.lock().unwrap().remove(&id);
        self.labels.lock().unwrap().remove(&id);
        self.folders.lock().unwrap().remove(&id);
        if let Some(child) = child {
            crate::worktree::kill_child_tree(child.pid());
            let _ = child.kill();
        }
    }

    /// Kill a job's current child tree now, if it is still the one running.
    fn kill_job_child(&self, id: u32, pid: u32) {
        if let Some(job) = self.jobs.lock().unwrap().get(&id) {
            if job.child.lock().unwrap().is_some_and(|c| c.pid == pid) {
                crate::worktree::kill_child_tree(pid);
            }
        }
    }

    /// Stop every process still tracked, tear down every worktree and remove
    /// every reproduction spec — called when the app exits so no orphaned test
    /// run, webServer, browser fleet, worktree or spec outlives the shell.
    ///
    /// Each test run is first asked to stop as Ctrl+C would, so Playwright
    /// closes its webServer and browsers itself; whatever still runs
    /// `QUIT_GRACE` later is killed with its process tree.
    pub fn kill_all(&self) {
        self.quitting.store(true, Ordering::SeqCst);
        let mut interrupted = false;
        for child in self.children.lock().unwrap().values() {
            interrupted |= crate::interrupt::interrupt(child.pid());
        }
        for job in self.jobs.lock().unwrap().values() {
            job.stop.store(true, Ordering::SeqCst);
            if let Some(child) = job.child.lock().unwrap().filter(|c| c.interruptible) {
                interrupted |= crate::interrupt::interrupt(child.pid);
            }
        }
        if interrupted {
            let deadline = std::time::Instant::now() + QUIT_GRACE;
            while self.any_test_running() && std::time::Instant::now() < deadline {
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        }
        for (_, child) in self.children.lock().unwrap().drain() {
            crate::worktree::kill_child_tree(child.pid());
            let _ = child.kill();
        }
        self.stopping.lock().unwrap().clear();
        for (_, job) in self.jobs.lock().unwrap().drain() {
            if let Some(child) = *job.child.lock().unwrap() {
                crate::worktree::kill_child_tree(child.pid);
            }
            crate::worktree::perform_cleanup(&job.cleanup, &job.cleaned);
        }
        for (_, spec) in self.specs.lock().unwrap().drain() {
            crate::repro::remove_spec(&spec);
        }
        self.labels.lock().unwrap().clear();
        self.folders.lock().unwrap().clear();
    }

    /// Whether a plain run, or a job's test or browser install, is still running.
    fn any_test_running(&self) -> bool {
        !self.children.lock().unwrap().is_empty()
            || self
                .jobs
                .lock()
                .unwrap()
                .values()
                .any(|job| job.child.lock().unwrap().is_some_and(|c| c.interruptible))
    }
}

/// A project's linked folder.
#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LinkRecord {
    pub path: String,
}

/// Links written by older builds stored a bare path string; accept either shape
/// so upgrading never drops an existing folder link.
#[derive(serde::Deserialize)]
#[serde(untagged)]
enum StoredLink {
    Path(String),
    Record(LinkRecord),
}

impl From<StoredLink> for LinkRecord {
    fn from(stored: StoredLink) -> Self {
        match stored {
            StoredLink::Path(path) => LinkRecord { path },
            StoredLink::Record(record) => record,
        }
    }
}

pub(crate) fn read_links(app: &AppHandle) -> HashMap<String, LinkRecord> {
    let raw: HashMap<String, StoredLink> = app
        .store(STORE_FILE)
        .ok()
        .and_then(|s| s.get(PROJECT_LINKS_KEY))
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();
    raw.into_iter().map(|(k, v)| (k, v.into())).collect()
}

fn write_links(app: &AppHandle, links: &HashMap<String, LinkRecord>) -> Result<(), String> {
    let store = app.store(STORE_FILE).map_err(|e| e.to_string())?;
    store.set(PROJECT_LINKS_KEY, json!(links));
    store.save().map_err(|e| e.to_string())?;
    // Editors read the links from the discovery file to pick their project.
    crate::refresh_discovery_file(app);
    Ok(())
}

/// The linked folder for a project, when one is set and still on disk. Used by
/// the reproduce/bisect drivers to resolve the repository to work against.
pub(crate) fn linked_folder(app: &AppHandle, project_id: &str) -> Option<LinkRecord> {
    read_links(app).remove(project_id)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectLink {
    path: String,
    exists: bool,
}

/// Upper bound on a folder picker's title, in characters.
const MAX_PICKER_TITLE_CHARS: usize = 200;

/// The folder holding the most of `linked` folders' repositories, where the
/// clones are kept: where a folder picker opens when nothing else names one.
/// `None` when nothing is linked, which leaves it to the system.
pub(crate) fn pick_start_near(linked: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    let mut counts: Vec<(PathBuf, usize)> = Vec::new();
    for folder in linked {
        let root = crate::folder_search::git_root(&folder).unwrap_or(folder);
        let Some(parent) = root.parent().filter(|p| p.is_dir()) else {
            continue;
        };
        match counts.iter_mut().find(|(known, _)| known == parent) {
            Some((_, count)) => *count += 1,
            None => counts.push((parent.to_path_buf(), 1)),
        }
    }
    counts.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    counts.into_iter().next().map(|(parent, _)| parent)
}

/// Native folder picker, titled `title` and opened at `start` when it is a
/// folder, else next to the folders linked to the projects
/// (`pick_start_near`). Returns `None` when the user cancels.
#[tauri::command]
pub async fn desktop_pick_folder(
    app: AppHandle,
    title: Option<String>,
    start: Option<String>,
) -> Option<String> {
    let mut dialog = app.dialog().file();
    if let Some(title) = title.map(|t| t.trim().chars().take(MAX_PICKER_TITLE_CHARS).collect::<String>()) {
        if !title.is_empty() {
            dialog = dialog.set_title(title);
        }
    }
    let linked: Vec<PathBuf> = read_links(&app).into_values().map(|r| PathBuf::from(r.path)).collect();
    // The blocking picker must not run on the IPC/async worker it was called
    // from — park it on a blocking thread and await the result. Where it opens
    // is read there too: it looks at the disk.
    tauri::async_runtime::spawn_blocking(move || {
        let start = start
            .map(PathBuf::from)
            .filter(|p| p.is_absolute() && p.is_dir())
            .or_else(|| pick_start_near(linked));
        if let Some(start) = start {
            dialog = dialog.set_directory(start);
        }
        dialog
            .blocking_pick_folder()
            .and_then(|f| f.into_path().ok())
            .map(|p| p.to_string_lossy().to_string())
    })
    .await
    .ok()
    .flatten()
}

/// Native multi-select picker for import archives, filtered to `.zip`. Opens at
/// `default_path` when it is an existing directory — the linked project folder,
/// so the import page's picker starts where the reports are. Returns an empty
/// list when the user cancels.
#[tauri::command]
pub async fn desktop_pick_import_files(
    app: AppHandle,
    default_path: Option<String>,
) -> Vec<LocalArchive> {
    let mut dialog = app
        .dialog()
        .file()
        .add_filter("Playwright archives", &["zip"]);
    if let Some(dir) = default_path {
        let path = PathBuf::from(&dir);
        if path.is_dir() {
            dialog = dialog.set_directory(path);
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        dialog
            .blocking_pick_files()
            .into_iter()
            .flatten()
            .filter_map(|f| f.into_path().ok())
            // The kind is unknown for a hand-picked file — the server decides
            // when it opens the archive.
            .map(|p| local_archive(&p, None))
            .collect()
    })
    .await
    .unwrap_or_default()
}

/// Whether `project_id` is a Piwi project id: digits only. The webview names a
/// project by it, and it becomes a folder name under the worktrees dir, so
/// nothing else is accepted.
pub(crate) fn valid_project_id(project_id: &str) -> bool {
    !project_id.is_empty()
        && project_id.len() <= 20
        && project_id.bytes().all(|b| b.is_ascii_digit())
}

#[tauri::command]
pub fn desktop_get_project_link(app: AppHandle, project_id: String) -> Option<ProjectLink> {
    read_links(&app).get(&project_id).map(|r| ProjectLink {
        exists: Path::new(&r.path).is_dir(),
        path: r.path.clone(),
    })
}

/// The other projects linked to `project_id`'s folder, by id, lowest first: one app's folder that several projects
/// run from, each with its own run variables (a tenant per project). Empty when the project has no link.
#[tauri::command]
pub fn desktop_folder_projects(app: AppHandle, project_id: String) -> Vec<String> {
    if !valid_project_id(&project_id) {
        return Vec::new();
    }
    others_linked_to_folder(&read_links(&app), &project_id)
}

fn others_linked_to_folder(links: &HashMap<String, LinkRecord>, project_id: &str) -> Vec<String> {
    let Some(own) = links.get(project_id) else {
        return Vec::new();
    };
    // As the runs compare folders: by real path, so a link through a symlink or another letter case is the same one.
    let own_folder = real_path(Path::new(&own.path));
    let mut others: Vec<String> = links
        .iter()
        .filter(|(id, link)| id.as_str() != project_id && real_path(Path::new(&link.path)) == own_folder)
        .map(|(id, _)| id.clone())
        .collect();
    others.sort_by_key(|id| (id.len(), id.clone()));
    others
}

/// Set (`path: Some`) or clear (`path: None`) the folder linked to a project.
#[tauri::command]
pub fn desktop_set_project_link(
    app: AppHandle,
    project_id: String,
    path: Option<String>,
) -> Result<(), String> {
    if !valid_project_id(&project_id) {
        return Err("invalid project id".into());
    }
    let mut links = read_links(&app);
    match path {
        Some(p) => {
            let folder = PathBuf::from(&p);
            if !folder.is_absolute() {
                return Err("the folder path must be absolute".into());
            }
            if !folder.is_dir() {
                return Err("the folder does not exist".into());
            }
            links.insert(project_id, LinkRecord { path: p });
        }
        None => {
            links.remove(&project_id);
        }
    }
    write_links(&app, &links)
}

#[derive(serde::Serialize)]
pub struct SpecCheck {
    folder: String,
    missing: Vec<String>,
}

/// The given spec paths that are absent from `folder`, in the order given and
/// without repeats.
///
/// A path that is absolute, or that climbs out of the folder, is skipped
/// rather than reported: it says nothing about whether the right folder is
/// linked, and the answer here only ever drives a warning.
fn missing_specs(folder: &Path, files: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    files
        .iter()
        .filter(|file| crate::folder_search::spec_in(folder, file) == Some(false))
        .filter(|file| seen.insert(file.as_str()))
        .cloned()
        .collect()
}

/// Which of a run's spec files the linked folder does not contain — the cheap
/// way to catch a project linked to the wrong checkout before spawning a run
/// whose failure would surface as a module-resolution stack trace.
#[tauri::command]
pub fn desktop_check_local_specs(
    app: AppHandle,
    project_id: String,
    files: Vec<String>,
) -> Result<SpecCheck, String> {
    let folder = read_links(&app)
        .get(&project_id)
        .map(|r| PathBuf::from(&r.path))
        .ok_or("no folder is linked to this project")?;
    if !folder.is_dir() {
        return Err("the linked folder no longer exists — pick it again".into());
    }
    Ok(SpecCheck {
        missing: missing_specs(&folder, &files),
        folder: folder.to_string_lossy().to_string(),
    })
}

/// How a folder fits a project before it is linked: whether it holds the
/// Playwright config and some of `specs` (the spec paths of the project's
/// runs, relative to the config's folder), whether it is a clone of
/// `repository_url`, and the folders above or below it that fit better.
#[tauri::command]
pub async fn desktop_check_project_folder(
    path: String,
    specs: Vec<String>,
    repository_url: Option<String>,
) -> Result<crate::folder_search::FolderCheck, String> {
    let folder = PathBuf::from(&path);
    if !folder.is_absolute() {
        return Err("the folder path must be absolute".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        crate::folder_search::check_folder(&folder, &specs, repository_url.as_deref())
    })
    .await
    .map_err(|e| e.to_string())
}

/// The folders on this machine that fit a project, best first: those its runs
/// were reported from (`working_dirs`), then the clones of `repository_url`
/// next to the folders linked to any project. Never one under the app's data
/// folder, where the throwaway checkouts of reproductions and bisects live.
#[tauri::command]
pub async fn desktop_suggest_project_folders(
    app: AppHandle,
    working_dirs: Vec<String>,
    specs: Vec<String>,
    repository_url: Option<String>,
) -> Result<Vec<crate::folder_search::FolderCandidate>, String> {
    let linked: Vec<PathBuf> = read_links(&app).into_values().map(|r| PathBuf::from(r.path)).collect();
    let excluded: Vec<PathBuf> = app.path().app_data_dir().into_iter().collect();
    tauri::async_runtime::spawn_blocking(move || {
        crate::folder_search::suggest_folders(&working_dirs, &linked, &specs, repository_url.as_deref(), &excluded)
    })
    .await
    .map_err(|e| e.to_string())
}

/// Resolve a file inside a `node_modules` reachable from `start`, walking up so
/// a package inside a monorepo with a hoisted root `node_modules` still
/// resolves. `candidates` are `node_modules`-relative paths tried at each level.
pub(crate) fn resolve_node_module(start: &Path, candidates: &[&str]) -> Option<PathBuf> {
    let mut dir = Some(start);
    for _ in 0..MAX_NODE_MODULES_WALK {
        let d = dir?;
        for candidate in candidates {
            let p = d.join("node_modules").join(candidate);
            if p.is_file() {
                return Some(p);
            }
        }
        dir = d.parent();
    }
    None
}

/// Find the linked folder's own Playwright CLI entry.
pub(crate) fn resolve_playwright_cli(start: &Path) -> Option<PathBuf> {
    resolve_node_module(start, &["@playwright/test/cli.js", "playwright/cli.js"])
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalEnvCheck {
    folder: String,
    exists: bool,
    /// Absolute path of the Playwright CLI entry the run would use, when found.
    playwright_cli: Option<String>,
}

/// What a local run would find at `folder`: whether the folder is still on disk,
/// and which Playwright CLI it would execute. A folder that is gone reports no
/// CLI — its ancestors say nothing about a checkout that is not there.
fn local_env(folder: &Path) -> LocalEnvCheck {
    let exists = folder.is_dir();
    LocalEnvCheck {
        folder: folder.to_string_lossy().to_string(),
        exists,
        playwright_cli: exists
            .then(|| resolve_playwright_cli(folder))
            .flatten()
            .map(|p| p.to_string_lossy().to_string()),
    }
}

/// Whether a local run could start at all: the linked folder is still there and
/// holds a Playwright installation. A missing folder or a missing Playwright is
/// reported rather than raised, so the dashboard can show the state before
/// anyone asks for a run.
#[tauri::command]
pub fn desktop_check_local_env(
    app: AppHandle,
    project_id: String,
) -> Result<LocalEnvCheck, String> {
    let folder = read_links(&app)
        .get(&project_id)
        .map(|r| PathBuf::from(&r.path))
        .ok_or("no folder is linked to this project")?;
    Ok(local_env(&folder))
}

/// Refuses `args` unless each option is one of [`ALLOWED_FLAGS`], written
/// `--name`, `--name=value` or `--name value`, a short one (`-G`, `-x`) without
/// `=`, which Playwright would read as the start of its value. The last
/// argument is never an option waiting for its value
/// ([`crate::spec_filter::VALUE_FLAGS`] given apart): Playwright would take the
/// argument the shell writes after it, such as a protected environment's
/// `--grep-invert`, as that value. A mode of `--debug` is one of
/// [`DEBUG_MODES`], and Playwright reads the argument after a bare `--debug`
/// as its mode unless it is an option ([`crate::spec_filter::read_args`]), so
/// a test filter there is refused.
pub(crate) fn validate_args(args: &[String]) -> Result<(), String> {
    for arg in args {
        if arg.contains('\0') {
            return Err("invalid argument".into());
        }
        if arg.starts_with('-') {
            let flag = arg.split('=').next().unwrap_or(arg);
            if !ALLOWED_FLAGS.contains(&flag) {
                return Err(format!("flag not allowed: {flag}"));
            }
            if !flag.starts_with("--") && flag != arg {
                return Err(format!("write {flag} without '='"));
            }
        }
    }
    if let Some(last) = args
        .last()
        .filter(|last| crate::spec_filter::VALUE_FLAGS.contains(&last.as_str()))
    {
        return Err(format!("{last} needs a value"));
    }
    let read = crate::spec_filter::read_args(args);
    for (index, arg) in args.iter().enumerate() {
        if read[index] != crate::spec_filter::Arg::Flag {
            continue;
        }
        if let Some(mode) = arg.strip_prefix("--debug=") {
            if !DEBUG_MODES.contains(&mode) {
                return Err(format!("--debug takes inspector or cli, not {mode:?}"));
            }
        } else if arg == "--debug" && read.get(index + 1) == Some(&crate::spec_filter::Arg::Value) {
            let mode = &args[index + 1];
            if !DEBUG_MODES.contains(&mode.as_str()) {
                return Err(format!(
                    "Playwright reads {mode} after --debug as its mode, inspector or cli: write the test filter before --debug"
                ));
            }
        }
    }
    Ok(())
}

/// A `piwi:local-run` event. `kind` selects which of the optional fields carries
/// the payload: `stdout`/`stderr`/`error` use `line`, `exit` uses `code` and
/// `stopped`, `phase` uses `phase` (a reproduce/bisect step header), `bisect`
/// uses `bisect`, and `repro` uses `repro` (what a repro spec recorded about its
/// run). `stopping` carries nothing: the run was asked to stop and winds down.
#[derive(Clone, serde::Serialize)]
pub(crate) struct RunEventPayload {
    pub id: u32,
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<i32>,
    /// For `exit`: whether the run was stopped (asked to stop, or still going as the app quit), whoever asked.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stopped: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bisect: Option<crate::worktree::BisectEvent>,
    /// For `repro`: the spec's recorded outcome, `null` when it recorded none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repro: Option<serde_json::Value>,
    /// For `lab`: the report `piwi flake --json` printed, `null` when it printed none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lab: Option<serde_json::Value>,
}

impl RunEventPayload {
    /// An event of `kind` for run `id` that carries nothing yet.
    fn of(id: u32, kind: &'static str) -> Self {
        Self {
            id,
            kind,
            line: None,
            code: None,
            stopped: None,
            phase: None,
            bisect: None,
            repro: None,
            lab: None,
        }
    }
    pub(crate) fn line(id: u32, kind: &'static str, text: String) -> Self {
        Self { line: Some(text), ..Self::of(id, kind) }
    }
    pub(crate) fn exit(id: u32, code: Option<i32>, stopped: bool) -> Self {
        Self { code, stopped: Some(stopped), ..Self::of(id, "exit") }
    }
    pub(crate) fn stopping(id: u32) -> Self {
        Self::of(id, "stopping")
    }
    pub(crate) fn phase(id: u32, phase: &str) -> Self {
        Self { phase: Some(phase.to_string()), ..Self::of(id, "phase") }
    }
    pub(crate) fn bisect(id: u32, event: crate::worktree::BisectEvent) -> Self {
        Self { bisect: Some(event), ..Self::of(id, "bisect") }
    }
    pub(crate) fn repro(id: u32, recorded: Option<serde_json::Value>) -> Self {
        Self { repro: Some(recorded.unwrap_or(serde_json::Value::Null)), ..Self::of(id, "repro") }
    }
    pub(crate) fn lab(id: u32, report: Option<serde_json::Value>) -> Self {
        Self { lab: Some(report.unwrap_or(serde_json::Value::Null)), ..Self::of(id, "lab") }
    }
}

/// The bundled server's run channel, and the address its runs' picks go to,
/// asked of `GET /api/desktop/run-channel` with the desktop token, once the
/// server at the port proved it holds the token (the readiness challenge), so
/// the token never goes to another process that took the port. None when it
/// does not answer a channel.
fn bundled_run_channel(port: u16, token: String) -> Option<(String, Option<String>)> {
    let server = crate::mcp_clients::ServerInfo { port, token };
    let body = crate::repro::local_get_json(&server, "/api/desktop/run-channel").ok()?;
    let channel = body.get("runChannel")?.as_str()?.to_string();
    let picks = body
        .get("picks")
        .and_then(|value| value.as_str())
        .map(str::to_string);
    Some((channel, picks))
}

/// What the bundled server names for a job in a throwaway checkout of the
/// linked folder `folder` (`GET /api/desktop/run-channel?folder=…`): its own run
/// channel, where picks go, and the run channel of the live editor whose
/// workspace holds the folder (`editor`), which a job nobody attends
/// (`attended` false) is given only by an editor that knows such runs. Asked
/// with the desktop token once the server at the port proved it holds it; None
/// when it does not answer a channel.
fn bundled_job_channel(
    port: u16,
    token: String,
    folder: &Path,
    attended: bool,
) -> Option<(String, Option<String>, Option<String>)> {
    let server = crate::mcp_clients::ServerInfo { port, token };
    let path = format!(
        "/api/desktop/run-channel?folder={}&attended={}",
        crate::repro::query_escape(&folder.to_string_lossy()),
        if attended { 1 } else { 0 }
    );
    let body = crate::repro::local_get_json(&server, &path).ok()?;
    let channel = body.get("runChannel")?.as_str()?.to_string();
    let text = |key: &str| {
        body.get(key)
            .and_then(|value| value.as_str())
            .map(str::to_string)
    };
    let editor = body
        .get("editor")
        .and_then(|editor| editor.get("runChannel"))
        .and_then(|value| value.as_str())
        .map(str::to_string);
    Some((channel, text("picks"), editor))
}

/// The environment of job `id`, which the shell runs in a throwaway checkout
/// of `commit` of the linked folder `folder`: on the run channel of the live
/// editor whose workspace holds the folder, as the bundled server names it,
/// else on the bundled server's ([`crate::hub_env::job_hub_env`]).
pub(crate) async fn job_hub_env(
    app: &AppHandle,
    id: u32,
    attended: bool,
    folder: &Path,
    commit: &str,
) -> Vec<(&'static str, String)> {
    let (port, token) = {
        let Some(server) = app.try_state::<crate::mcp_clients::ServerInfo>() else {
            return crate::hub_env::hub_env(None, None, id, attended);
        };
        (server.port, server.token.clone())
    };
    let folder = folder.to_path_buf();
    let found = tauri::async_runtime::spawn_blocking(move || {
        bundled_job_channel(port, token, &folder, attended)
    })
    .await
    .ok()
    .flatten();
    let (channel, picks, editor) = match found {
        Some((channel, picks, editor)) => (Some(channel), picks, editor),
        None => (None, None, None),
    };
    crate::hub_env::job_hub_env(
        channel.as_deref(),
        picks.as_deref(),
        editor.as_deref(),
        id,
        attended,
        commit,
    )
}

/// The environment naming the bundled server as run `id`'s hub, and as where
/// its tests' picks go ([`crate::hub_env::hub_env`]), read from the server as
/// the run starts; the run's name alone when the server names no hub.
/// `attended`: whether a person attends the run, whose failures the server may
/// then hold for them.
pub(crate) async fn bundled_hub_env(
    app: &AppHandle,
    id: u32,
    attended: bool,
) -> Vec<(&'static str, String)> {
    let (port, token) = {
        let Some(server) = app.try_state::<crate::mcp_clients::ServerInfo>() else {
            return crate::hub_env::hub_env(None, None, id, attended);
        };
        (server.port, server.token.clone())
    };
    let found = tauri::async_runtime::spawn_blocking(move || bundled_run_channel(port, token))
        .await
        .ok()
        .flatten();
    let (channel, picks) = found.unzip();
    crate::hub_env::hub_env(channel.as_deref(), picks.flatten().as_deref(), id, attended)
}

/// Tell the bundled server what the run named `run_ref` runs
/// (`POST /api/desktop/runs/started`, Playwright's arguments after `test`), so
/// its hub names the run's command to Piwi Picker and to agents. On its own
/// thread, once the server at the port proved it holds the token; nothing
/// without a server.
fn tell_run_started(app: &AppHandle, run_ref: String, args: Vec<String>) {
    let Some(server) = app.try_state::<crate::mcp_clients::ServerInfo>() else {
        return;
    };
    let server = crate::mcp_clients::ServerInfo {
        port: server.port,
        token: server.token.clone(),
    };
    std::thread::spawn(move || {
        let body = json!({ "ref": run_ref, "args": args });
        let _ = crate::run_target::local_call(&server, "POST", "/api/desktop/runs/started", Some(&body));
    });
}

/// The folder a run started in `folder` reads as its own (Playwright's `process.cwd()`): the path with its links
/// resolved on macOS and Linux, as the shell spells it on Windows.
pub(crate) fn playwright_folder(folder: &Path) -> String {
    let real = if cfg!(windows) { dunce::simplified(folder).to_path_buf() } else { real_path(folder) };
    real.to_string_lossy().into_owned()
}

/// Run `playwright test <args>` for `project_id` in its linked folder, using the
/// bundled Node sidecar and the folder's own Playwright package, for
/// `environment` when the window names one ([`crate::environments`]). Returns a
/// run id; progress arrives as `piwi:local-run` events carrying that id.
#[tauri::command]
pub async fn desktop_run_local_tests(
    app: AppHandle,
    project_id: String,
    args: Vec<String>,
    origin_ref: Option<String>,
    environment: Option<crate::environments::EnvironmentPick>,
) -> Result<u32, String> {
    validate_args(&args)?;
    if !valid_project_id(&project_id) {
        return Err("not a project id".into());
    }
    let origin_ref = crate::worktree::origin_reference(None, origin_ref)?;
    let origin = crate::worktree::origin_env("desktop", origin_ref.as_deref());

    let folder = read_links(&app)
        .get(&project_id)
        .map(|r| PathBuf::from(&r.path))
        .ok_or("no folder is linked to this project")?;
    if !folder.is_dir() {
        return Err("the linked folder no longer exists — pick it again".into());
    }
    let cli = resolve_playwright_cli(&folder).ok_or(
        "no Playwright installation found in the linked folder (or its parents) — run your package manager's install first",
    )?;

    let settings =
        crate::environments::read_settings_for_run(&app, &project_id, environment).await?;
    let args = settings.args(crate::spec_filter::anchored_filters(
        &playwright_folder(&folder),
        &args,
        cfg!(windows),
    ))?;
    let id = spawn_tests(&app, &folder, &cli, args, settings.envs(), origin, |_, _| {}).await?;
    if let Some(origin_ref) = origin_ref {
        app.state::<LocalRuns>().note_origin(id, origin_ref);
    }
    Ok(id)
}

/// Emit an event that carries run `id`'s verdict, and keep it with the run's
/// end, for a window that reloads meanwhile ([`LocalRuns::keep_verdict`]).
pub(crate) fn emit_verdict(app: &AppHandle, payload: RunEventPayload) {
    if let Some(runs) = app.try_state::<LocalRuns>() {
        runs.keep_verdict(payload.id, payload.clone());
    }
    let _ = app.emit(RUN_EVENT, &payload);
}

/// Spawn `playwright test <args>` with `cli`, the folder's Playwright, in
/// `folder` with the bundled Node sidecar, the checked run variables, their names and
/// the environment's `PIWI_ENVIRONMENT` (`variables`, [`crate::environments::RunSettings::envs`])
/// first, then `envs` beside the run's own (the hub's, the colors, the folder's
/// `PATH`), which a run variable never names, and stream its output as
/// `piwi:local-run` events. `on_exit` hears its
/// exit code once it ends, before the window does, and whether a stop was asked
/// for it. Returns the run id.
pub(crate) async fn spawn_tests(
    app: &AppHandle,
    folder: &Path,
    cli: &Path,
    args: Vec<String>,
    variables: Vec<(String, String)>,
    envs: Vec<(&'static str, String)>,
    on_exit: impl FnOnce(Option<i32>, bool) + Send + 'static,
) -> Result<u32, String> {
    let attended = crate::hub_env::attended_args(&args);
    let started_args = args.clone();
    let mut cmd_args: Vec<String> = vec![node_path(cli), "test".into()];
    cmd_args.extend(args);

    let id = app.state::<LocalRuns>().allocate_id();
    let hub = bundled_hub_env(app, id, attended).await;
    let command = app
        .shell()
        .sidecar(crate::NODE_SIDECAR)
        .map_err(|e| e.to_string())?
        .args(cmd_args)
        .current_dir(folder)
        .envs(variables)
        .envs(crate::worktree::run_path_env(app, folder))
        .envs(COLOR_ENV)
        .envs(envs)
        .envs(hub);

    let (mut rx, child) = command.spawn().map_err(|e| e.to_string())?;

    let state = app.state::<LocalRuns>();
    {
        // Checked under the lock `kill_all` drains, so a run spawned as the app quits never outlives it.
        let mut children = state.children.lock().unwrap();
        if state.quitting.load(Ordering::SeqCst) {
            drop(children);
            crate::worktree::kill_child_tree(child.pid());
            let _ = child.kill();
            return Err("the app is quitting".into());
        }
        state.label(id, run_label("tests", folder));
        state.track_folder(id, folder);
        children.insert(id, child);
    }
    crate::run_target::hand_local_runs(app);
    tell_run_started(app, crate::hub_env::run_ref(id, attended), started_args);

    let emit_app = app.clone();
    let mut on_exit = Some(on_exit);
    tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
            let payload = match event {
                CommandEvent::Stdout(line) => RunEventPayload::line(
                    id,
                    "stdout",
                    String::from_utf8_lossy(&line).trim_end().to_string(),
                ),
                CommandEvent::Stderr(line) => RunEventPayload::line(
                    id,
                    "stderr",
                    String::from_utf8_lossy(&line).trim_end().to_string(),
                ),
                CommandEvent::Error(err) => RunEventPayload::line(id, "error", err),
                CommandEvent::Terminated(status) => {
                    let stopped = emit_app.try_state::<LocalRuns>().is_some_and(|runs| {
                        let stopped = runs.note_exit(id, status.code);
                        runs.end_child(id);
                        stopped
                    });
                    crate::run_target::hand_local_runs(&emit_app);
                    if let Some(on_exit) = on_exit.take() {
                        on_exit(status.code, stopped);
                    }
                    RunEventPayload::exit(id, status.code, stopped)
                }
                _ => continue,
            };
            let _ = emit_app.emit(RUN_EVENT, &payload);
        }
    });

    Ok(id)
}

/// The local runs still going and the latest that ended, with their exit
/// codes: a window that reloaded follows its runs again from them.
#[tauri::command]
pub fn desktop_local_runs(app: AppHandle) -> LocalRunsState {
    app.state::<LocalRuns>().state()
}

/// Stop a running local process as Ctrl+C would in a terminal (see
/// `interrupt.rs`): Playwright stops its workers and the reporter still sends
/// the run's end. A process still running `STOP_GRACE` later — or asked to stop
/// a second time, or one that cannot be interrupted — is killed with its process
/// tree (the test may have spawned browsers or a webServer). With `graceful`, a
/// stop asked while one goes on does nothing ([`stop_local_run`]).
///
/// For a reproduce/bisect job the stop flag is raised first, so its driver
/// starts no further step once the current child exits, then resets any bisect
/// and removes the worktree. A run that already exited is a no-op.
#[tauri::command]
pub async fn desktop_stop_local_tests(app: AppHandle, run_id: u32, graceful: Option<bool>) -> Result<(), String> {
    stop_local_run(&app, run_id, graceful.unwrap_or(false));
    Ok(())
}

/// Ask run `run_id` to stop ([`desktop_stop_local_tests`]), saying so with a
/// `stopping` event the first time. Asked again, it is killed at once, unless
/// `graceful`: a stop nobody pressed twice (a team instance's, or one the
/// window asks as the run starts) leaves a stop that goes on to wind down.
pub(crate) fn stop_local_run(app: &AppHandle, run_id: u32, graceful: bool) {
    let state = app.state::<LocalRuns>();
    let job = state.jobs.lock().unwrap().get(&run_id).map(|job| {
        (
            job.stop.swap(true, Ordering::SeqCst),
            *job.child.lock().unwrap(),
        )
    });
    if let Some((already_stopping, child)) = job {
        if !already_stopping {
            let _ = app.emit(RUN_EVENT, &RunEventPayload::stopping(run_id));
        }
        let Some(child) = child else {
            return;
        };
        if already_stopping && graceful {
            return;
        }
        if already_stopping || !child.interruptible || !crate::interrupt::interrupt(child.pid) {
            state.kill_job_child(run_id, child.pid);
        } else {
            after_grace(app, move |runs| runs.kill_job_child(run_id, child.pid));
        }
        return;
    }

    let pid = state.children.lock().unwrap().get(&run_id).map(|c| c.pid());
    let Some(pid) = pid else {
        return;
    };
    let already_stopping = !state.stopping.lock().unwrap().insert(run_id);
    if !already_stopping {
        let _ = app.emit(RUN_EVENT, &RunEventPayload::stopping(run_id));
    }
    if already_stopping && graceful {
        return;
    }
    if already_stopping || !crate::interrupt::interrupt(pid) {
        state.kill_child(run_id);
    } else {
        after_grace(app, move |runs| runs.kill_child(run_id));
    }
}

/// Run `force` once `STOP_GRACE` has passed — on a plain thread, since the wait
/// must not hold up the async runtime.
fn after_grace(app: &AppHandle, force: impl FnOnce(&LocalRuns) + Send + 'static) {
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(crate::interrupt::STOP_GRACE);
        if let Some(runs) = app.try_state::<LocalRuns>() {
            force(&runs);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_run_is_named_after_its_linked_folder() {
        assert_eq!(run_label("tests", Path::new("/work/shop")), "tests in shop");
        assert_eq!(run_label("the bisect", Path::new("/work/admin/")), "the bisect in admin");
        assert_eq!(run_label("tests", Path::new("/")), "tests");
    }

    #[test]
    fn quitting_removes_the_reproduction_specs_still_on_disk() {
        let dir = std::env::temp_dir().join(format!("piwi-quit-spec-{}", std::process::id()));
        let specs = dir.join("tests").join("piwi-repro");
        std::fs::create_dir_all(&specs).unwrap();
        let spec = specs.join("piwi-repro-abc.spec.ts");
        std::fs::write(&spec, "").unwrap();

        let runs = LocalRuns::default();
        runs.track_spec(1, spec.clone());
        runs.kill_all();
        assert!(!spec.exists());
        assert!(!specs.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_window_that_reloads_finds_each_run_running_or_ended_with_its_code() {
        let runs = LocalRuns::default();
        assert_eq!(
            serde_json::to_value(runs.state()).unwrap(),
            json!({ "running": [], "stopping": [], "ended": [], "origins": [] })
        );
        runs.note_exit(3, Some(1));
        runs.note_exit(4, None);
        assert_eq!(
            serde_json::to_value(runs.state().ended).unwrap(),
            json!([{ "id": 3, "code": 1, "stopped": false }, { "id": 4, "code": null, "stopped": false }])
        );
        for id in 10..(10 + ENDED_KEPT as u32) {
            runs.note_exit(id, Some(0));
        }
        let ended = runs.state().ended;
        assert_eq!(ended.len(), ENDED_KEPT);
        assert_eq!(ended[0].id, 10);
    }

    #[test]
    fn a_window_that_reloads_reads_a_run_s_verdict_with_its_end_and_each_step_s_origin() {
        let runs = LocalRuns::default();
        runs.note_origin(5, "desktop:abc".into());
        runs.note_origin(6, "desktop:abc".into());
        runs.keep_verdict(5, RunEventPayload::repro(5, Some(json!({ "status": "failed" }))));
        runs.note_exit(5, Some(1));
        let state = serde_json::to_value(runs.state()).unwrap();
        assert_eq!(
            state["ended"],
            json!([{
                "id": 5,
                "code": 1,
                "stopped": false,
                "events": [{ "id": 5, "kind": "repro", "repro": { "status": "failed" } }]
            }])
        );
        assert_eq!(
            state["origins"],
            json!([{ "id": 5, "originRef": "desktop:abc" }, { "id": 6, "originRef": "desktop:abc" }])
        );
        // A verdict goes with its own run's end alone, and an origin goes once its end is no longer kept.
        runs.note_exit(6, Some(0));
        assert!(runs.state().ended[1].events.is_empty());
        for id in 100..(100 + ENDED_KEPT as u32) {
            runs.note_exit(id, Some(0));
        }
        assert!(runs.state().origins.is_empty());
    }

    #[test]
    fn the_other_projects_of_a_folder_are_named_lowest_id_first() {
        let link = |path: &str| LinkRecord { path: path.to_string() };
        let links: HashMap<String, LinkRecord> = [
            ("12".to_string(), link("/code/shop")),
            ("3".to_string(), link("/code/shop/")),
            ("7".to_string(), link("/code/shop")),
            ("9".to_string(), link("/code/admin")),
        ]
        .into_iter()
        .collect();
        assert_eq!(others_linked_to_folder(&links, "7"), vec!["3".to_string(), "12".to_string()]);
        assert!(others_linked_to_folder(&links, "9").is_empty());
        assert!(others_linked_to_folder(&links, "4").is_empty());
    }

    #[test]
    fn takes_the_allowed_flags_in_the_forms_playwright_reads_as_written() {
        let args = |list: &[&str]| list.iter().map(|a| a.to_string()).collect::<Vec<_>>();
        for taken in [
            args(&["tests/a.spec.ts:3", "-G", "@slow", "-x"]),
            args(&["--shuffle", "--pass-with-no-tests"]),
            args(&["--shuffle=42", "--grep", "pays"]),
            args(&["--shuffle", "42", "--max-failures=1"]),
            args(&["--project", "chromium", "--grep=a=b", "--last-failed"]),
        ] {
            assert!(validate_args(&taken).is_ok(), "{taken:?}");
        }
        for refused in [
            args(&["--grep-invert=x"]),
            args(&["--grep-invert", "x"]),
            args(&["--config=x"]),
            args(&["-g", "x"]),
            args(&["-Gx"]),
            args(&["-G=x"]),
            args(&["-x=1"]),
            args(&["-xG", "x"]),
            args(&["a\0b"]),
        ] {
            assert!(validate_args(&refused).is_err(), "{refused:?}");
        }
    }

    #[test]
    fn a_debug_mode_is_inspector_or_cli() {
        let args = |list: &[&str]| list.iter().map(|a| a.to_string()).collect::<Vec<_>>();
        for taken in [
            args(&["tests/a.spec.ts", "--debug"]),
            args(&["tests/a.spec.ts", "--debug", "cli"]),
            args(&["--debug", "inspector", "tests/a.spec.ts"]),
            args(&["--debug=cli", "tests/a.spec.ts"]),
            args(&["--debug", "--headed", "tests/a.spec.ts"]),
            args(&["--grep", "--debug", "tests/a.spec.ts"]),
        ] {
            assert!(validate_args(&taken).is_ok(), "{taken:?}");
        }
        for refused in [
            args(&["--debug", "tests/a.spec.ts"]),
            args(&["--debug", "Cli"]),
            args(&["--debug="]),
            args(&["--debug=tests/a.spec.ts"]),
        ] {
            let error = validate_args(&refused).unwrap_err();
            assert!(error.contains("inspector or cli"), "{refused:?}: {error}");
        }
    }

    #[test]
    fn the_last_argument_never_waits_for_a_value() {
        let args = |list: &[&str]| list.iter().map(|a| a.to_string()).collect::<Vec<_>>();
        // Playwright gives such an option the argument the shell writes next, such as a protected environment's
        // `--grep-invert`.
        for refused in [
            args(&["--grep"]),
            args(&["tests/a.spec.ts", "-G"]),
            args(&["--project", "api", "--timeout"]),
        ] {
            assert!(validate_args(&refused).is_err(), "{refused:?}");
        }
        assert!(validate_args(&args(&["--shuffle"])).is_ok());
        assert!(validate_args(&args(&["--project", "api", "web"])).is_ok());
        for flag in crate::spec_filter::VALUE_FLAGS {
            assert!(ALLOWED_FLAGS.contains(&flag), "{flag}");
        }
    }

    #[test]
    fn a_project_id_is_digits_only() {
        assert!(valid_project_id("1"));
        assert!(valid_project_id("4021"));
        for bad in ["", "../../etc", "1/2", "1.0", "-1", " 1", "abc", &"9".repeat(21)] {
            assert!(!valid_project_id(bad), "{bad:?} should be rejected");
        }
    }

    #[test]
    fn a_run_is_found_by_its_folder_until_it_is_forgotten() {
        let folder = std::env::temp_dir().join(format!("piwi-runs-in-{}", std::process::id()));
        std::fs::create_dir_all(folder.join("sub")).unwrap();
        let runs = LocalRuns::default();
        assert!(!runs.runs_in(&folder));
        runs.track_folder(4, &folder);
        assert!(runs.runs_in(&folder));
        assert!(runs.runs_in(&folder.join("sub").join("..")));
        assert!(!runs.runs_in(&folder.join("sub")));
        runs.forget_child(4);
        assert!(!runs.runs_in(&folder));
        runs.track_folder(5, &folder);
        runs.track_folder(6, &folder.join("sub"));
        runs.track_folder(7, &folder);
        assert_eq!(runs.folders(), vec![folder.clone(), folder.join("sub")]);
        runs.kill_all();
        assert!(!runs.runs_in(&folder));
        assert!(runs.folders().is_empty());
        let _ = std::fs::remove_dir_all(&folder);
    }

    #[test]
    fn a_run_that_ends_once_the_app_quits_ends_stopped() {
        let runs = LocalRuns::default();
        runs.track_folder(4, Path::new("/work/shop"));
        runs.track_folder(5, Path::new("/work/admin"));
        assert!(!runs.end_child(4), "a run that ends on its own");
        runs.kill_all();
        assert!(runs.end_child(5), "killed as the app quits");
    }

    #[test]
    fn a_run_killed_after_it_was_asked_to_stop_ends_stopped() {
        let runs = LocalRuns::default();
        runs.stopping.lock().unwrap().insert(4);
        runs.kill_child(4);
        assert!(runs.end_child(4), "killed by a second stop, or after the grace");
        assert!(!runs.end_child(4), "its stop goes with its end");
    }

    #[test]
    fn a_window_that_reloads_reads_which_runs_were_asked_to_stop() {
        let job = |stop: bool| Job {
            stop: Arc::new(AtomicBool::new(stop)),
            child: Arc::new(Mutex::new(None)),
            cleanup: crate::worktree::Cleanup {
                git: PathBuf::from("git"),
                folder: PathBuf::from("/work/shop"),
                worktree: PathBuf::from("/tmp/wt"),
                bisect: false,
            },
            cleaned: Arc::new(AtomicBool::new(false)),
        };
        let runs = LocalRuns::default();
        runs.register_job(4, job(false));
        runs.register_job(5, job(true));
        assert_eq!(runs.state().running, [4, 5]);
        assert_eq!(runs.state().stopping, [5], "a job asked to stop winds down");

        runs.stopping.lock().unwrap().insert(6);
        assert!(runs.note_exit(6, Some(130)), "a plain run asked to stop");
        runs.end_child(6);
        assert!(!runs.note_exit(4, Some(1)));
        runs.drop_job(4);
        assert!(runs.note_exit(5, Some(1)));
        runs.drop_job(5);
        let ended: Vec<(u32, bool)> = runs.state().ended.iter().map(|end| (end.id, end.stopped)).collect();
        assert_eq!(ended, [(6, true), (4, false), (5, true)]);
    }

    #[test]
    fn the_exit_says_whether_the_run_was_stopped_and_a_stop_says_it_began() {
        assert_eq!(
            serde_json::to_value(RunEventPayload::exit(3, Some(130), true)).unwrap(),
            json!({ "id": 3, "kind": "exit", "code": 130, "stopped": true })
        );
        assert_eq!(
            serde_json::to_value(RunEventPayload::exit(3, Some(1), false)).unwrap(),
            json!({ "id": 3, "kind": "exit", "code": 1, "stopped": false })
        );
        assert_eq!(
            serde_json::to_value(RunEventPayload::stopping(3)).unwrap(),
            json!({ "id": 3, "kind": "stopping" })
        );
    }

    #[test]
    fn nothing_is_running_before_a_run_starts() {
        assert_eq!(LocalRuns::default().active_count(), 0);
    }

    /// A folder holding `tests/a.spec.ts`, removed when the test ends.
    struct Checkout(PathBuf);

    impl Checkout {
        fn new(label: &str) -> Self {
            use std::sync::atomic::AtomicU32;
            static COUNTER: AtomicU32 = AtomicU32::new(0);
            let unique = COUNTER.fetch_add(1, Ordering::SeqCst);
            let path = std::env::temp_dir()
                .join(format!("piwi-run-{label}-{}-{unique}", std::process::id()));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(path.join("tests")).expect("create checkout");
            std::fs::write(path.join("tests").join("a.spec.ts"), "").expect("write spec");
            Self(path)
        }
    }

    impl Drop for Checkout {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn reports_only_the_specs_the_folder_does_not_hold() {
        let checkout = Checkout::new("partial");

        let missing = missing_specs(
            &checkout.0,
            &["tests/a.spec.ts".into(), "tests/example.spec.ts".into()],
        );

        assert_eq!(missing, vec!["tests/example.spec.ts".to_string()]);
    }

    #[test]
    fn reports_nothing_when_every_spec_is_present() {
        let checkout = Checkout::new("complete");
        assert!(missing_specs(&checkout.0, &["tests/a.spec.ts".into()]).is_empty());
    }

    #[test]
    fn reports_each_missing_spec_once() {
        let checkout = Checkout::new("dupes");

        let missing = missing_specs(
            &checkout.0,
            &["tests/gone.spec.ts".into(), "tests/gone.spec.ts".into()],
        );

        assert_eq!(missing, vec!["tests/gone.spec.ts".to_string()]);
    }

    #[test]
    fn skips_paths_that_cannot_be_judged_against_the_folder() {
        let checkout = Checkout::new("outside");

        let missing = missing_specs(
            &checkout.0,
            &["../elsewhere/b.spec.ts".into(), "/abs/c.spec.ts".into()],
        );

        assert!(missing.is_empty());
    }

    #[test]
    fn directories_do_not_count_as_specs() {
        let checkout = Checkout::new("dir");
        assert_eq!(
            missing_specs(&checkout.0, &["tests".into()]),
            vec!["tests".to_string()]
        );
    }

    /// Put a Playwright package in this folder's own `node_modules`.
    fn install_playwright(dir: &Path) {
        let package = dir.join("node_modules").join("@playwright").join("test");
        std::fs::create_dir_all(&package).expect("create playwright package");
        std::fs::write(package.join("cli.js"), "").expect("write cli");
    }

    /// Where `install_playwright` leaves the CLI, in the form the check reports.
    fn installed_cli(dir: &Path) -> String {
        dir.join("node_modules")
            .join("@playwright")
            .join("test")
            .join("cli.js")
            .to_string_lossy()
            .to_string()
    }

    #[test]
    fn finds_the_playwright_installed_in_the_folder() {
        let checkout = Checkout::new("env-installed");
        install_playwright(&checkout.0);

        let env = local_env(&checkout.0);

        assert!(env.exists);
        assert_eq!(env.playwright_cli, Some(installed_cli(&checkout.0)));
    }

    #[test]
    fn finds_a_playwright_hoisted_to_a_parent_folder() {
        let root = Checkout::new("env-hoisted");
        install_playwright(&root.0);
        let package = root.0.join("packages").join("web");
        std::fs::create_dir_all(&package).expect("create package folder");

        let env = local_env(&package);

        assert!(env.exists);
        assert_eq!(env.playwright_cli, Some(installed_cli(&root.0)));
    }

    #[test]
    fn reports_no_cli_when_the_folder_has_no_playwright() {
        let checkout = Checkout::new("env-bare");

        let env = local_env(&checkout.0);

        assert!(env.exists);
        assert_eq!(env.playwright_cli, None);
    }

    #[test]
    fn reports_a_folder_that_is_not_on_disk() {
        let checkout = Checkout::new("env-missing");
        install_playwright(&checkout.0);
        let gone = checkout.0.join("moved-away");

        let env = local_env(&gone);

        assert!(!env.exists);
        assert_eq!(env.playwright_cli, None);
        assert_eq!(env.folder, gone.to_string_lossy());
    }
}

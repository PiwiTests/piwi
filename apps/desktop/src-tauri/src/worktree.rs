// Reproducing a failure, running a Flake Lab session and driving a git bisect
// against a linked project folder, without ever touching the user's checkout.
//
// A reproduction, a lab session and a bisect all run in a throwaway `git worktree` of a commit,
// created under this app's data dir — never inside the linked folder — so the
// user's HEAD, uncommitted changes and `node_modules` are left alone. The worktree
// is the whole repository's, and each job runs Playwright in the linked folder's
// place in it (`RepoPlace`), which holds the config: a monorepo's subfolder as
// well as the root. Dependencies install where the lockfile is (`install_folder`),
// the linked folder or the workspace root above it. The shell
// drives every step itself (checkout · install · browser · test, and for a bisect
// the good/bad loop) and streams progress into the Local runs tray on the same
// `piwi:local-run` channel a normal local run uses.
//
// The webview only ever names a project and a commit window, for a lab session
// a test case id and bounded numbers, for an editor's lab job the request, and
// the environment by its id, whose run variables the shell reads itself;
// `git` is invoked through a fixed set of subcommands with validated arguments
// (SHAs match `^[0-9a-f]{7,40}$`, worktree paths are canonicalized and must sit
// under the worktrees dir). A lab session reads the commit of the test's latest
// failure from the bundled server itself, a lab job its commit and plan, and
// the `piwi flake` arguments and environment are built here.

use std::io::{BufRead, BufReader};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Emitter as _, Manager as _};
use tauri_plugin_shell::process::CommandEvent;
use tauri_plugin_shell::ShellExt as _;

use crate::environments::{EnvFileCopy, EnvironmentPick, RunSettings};
use crate::mcp_clients::ServerInfo;
use crate::node_path;
use crate::repro::local_get_json;
use crate::runner::{
    linked_folder, resolve_playwright_cli, validate_args, Job, JobChild, LocalRuns,
    RunEventPayload, COLOR_ENV, RUN_EVENT,
};

/// A bisect progress event carried on a `piwi:local-run` event of kind `bisect`.
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BisectEvent {
    /// `step` (a new candidate), `verdict` (good/bad/skipped), or `result` (done).
    pub event: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub steps_estimate: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verdict: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_bad: Option<FirstBad>,
}

/// The first bad commit a bisect named, as `git show -s` reported it.
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FirstBad {
    pub sha: String,
    pub subject: String,
    pub author: Option<String>,
    pub date: Option<String>,
}

/// How to tear a job's worktree down: reset an in-progress bisect, then remove
/// the worktree from the main repo (`folder`, the repository's root). Run once,
/// whether the driver finishes, the user stops it, or the app quits.
pub struct Cleanup {
    pub git: PathBuf,
    pub folder: PathBuf,
    pub worktree: PathBuf,
    pub bisect: bool,
}

// ── Pure helpers (unit-tested) ────────────────────────────────────────────────

/// A commit reference the webview may hand us: 7–40 lowercase hex. Anything else
/// is rejected before it reaches a `git` argument.
pub(crate) fn valid_sha(sha: &str) -> bool {
    let len = sha.len();
    (7..=40).contains(&len)
        && sha
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// The package managers a worktree install can use, chosen from the lockfile.
#[derive(Debug, PartialEq, Clone, Copy)]
pub(crate) enum PackageManager {
    Npm,
    Pnpm,
    Yarn,
}

impl PackageManager {
    const ALL: [PackageManager; 3] = [PackageManager::Npm, PackageManager::Pnpm, PackageManager::Yarn];

    /// The lockfile whose presence selects this manager.
    fn lockfile(self) -> &'static str {
        match self {
            PackageManager::Npm => "package-lock.json",
            PackageManager::Pnpm => "pnpm-lock.yaml",
            PackageManager::Yarn => "yarn.lock",
        }
    }

    /// The tool name and the frozen-install arguments for a clean install.
    fn install_command(self) -> (&'static str, &'static [&'static str]) {
        match self {
            PackageManager::Npm => ("npm", &["ci"]),
            PackageManager::Pnpm => ("pnpm", &["install", "--frozen-lockfile"]),
            PackageManager::Yarn => ("yarn", &["install", "--frozen-lockfile"]),
        }
    }
}

/// Which package manager a folder uses, read from its lockfile. npm is the
/// baseline when no lockfile — or only `package-lock.json` — is present.
pub(crate) fn detect_package_manager(folder: &Path) -> PackageManager {
    if folder.join("pnpm-lock.yaml").is_file() {
        PackageManager::Pnpm
    } else if folder.join("yarn.lock").is_file() {
        PackageManager::Yarn
    } else {
        PackageManager::Npm
    }
}

/// The folder of `worktree` whose dependencies a job installs, relative to its root: the nearest folder from `sub`
/// (the linked folder's place) up to the root that holds a lockfile, the folder's own or its workspace root's, else
/// `sub`.
pub(crate) fn install_folder(worktree: &Path, sub: &Path) -> PathBuf {
    sub.ancestors()
        .find(|rel| {
            PackageManager::ALL
                .iter()
                .any(|pm| worktree.join(rel).join(pm.lockfile()).is_file())
        })
        .unwrap_or(sub)
        .to_path_buf()
}

/// Whether two files exist and hold byte-identical contents — the test for the
/// cheap install path: an unchanged lockfile means the worktree can share the
/// linked folder's `node_modules` instead of installing.
pub(crate) fn files_equal(a: &Path, b: &Path) -> bool {
    match (std::fs::read(a), std::fs::read(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => false,
    }
}

/// git's own bisect progress, parsed from the output of a `bisect` step:
/// `Bisecting: N revisions left to test after this (roughly M steps)` names the
/// remaining work, and the following `[<sha>] <subject>` line names the commit it
/// checked out.
#[derive(Debug, PartialEq)]
pub(crate) struct BisectProgress {
    pub revisions_left: u32,
    pub steps_remaining: u32,
    pub sha: Option<String>,
}

pub(crate) fn parse_bisect_progress(output: &str) -> Option<BisectProgress> {
    let mut progress: Option<BisectProgress> = None;
    for line in output.lines() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("Bisecting: ") {
            // "N revisions left to test after this (roughly M steps)"
            let revisions_left = rest
                .split_whitespace()
                .next()
                .and_then(|n| n.parse().ok())?;
            let steps_remaining = rest
                .split("roughly ")
                .nth(1)
                .and_then(|tail| tail.split_whitespace().next())
                .and_then(|n| n.parse().ok())
                .unwrap_or(0);
            progress = Some(BisectProgress {
                revisions_left,
                steps_remaining,
                sha: None,
            });
        } else if let (Some(p), Some(sha)) = (progress.as_mut(), parse_candidate_sha(line)) {
            p.sha = Some(sha);
        }
    }
    progress
}

/// The commit sha from a `[<40-hex>] <subject>` checkout line, if the line is one.
fn parse_candidate_sha(line: &str) -> Option<String> {
    let rest = line.strip_prefix('[')?;
    let (sha, _) = rest.split_once(']')?;
    (sha.len() >= 7 && sha.bytes().all(|b| b.is_ascii_hexdigit())).then(|| sha.to_lowercase())
}

/// The first bad commit's sha, parsed from `<sha> is the first bad commit`.
pub(crate) fn parse_first_bad(output: &str) -> Option<String> {
    for line in output.lines() {
        if let Some(sha) = line.trim().strip_suffix(" is the first bad commit") {
            if sha.len() >= 7 && sha.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Some(sha.to_lowercase());
            }
        }
    }
    None
}

/// What a lab session runs, as the webview asks for it: one suspect's arm, or
/// every arm (and every condition at once with `all`), the runs of each arm and
/// the budget. Bounded here, so only whole numbers reach the command line.
#[derive(Debug, Default, Clone, PartialEq)]
pub(crate) struct FlakeLabOptions {
    pub suspect: Option<u32>,
    pub all: bool,
    pub runs: Option<u32>,
    pub budget_minutes: Option<u32>,
}

impl FlakeLabOptions {
    pub(crate) fn validate(&self) -> Result<(), String> {
        if self.suspect.is_some() && self.all {
            return Err("run one suspect or all of them, not both".into());
        }
        if self.suspect.is_some_and(|n| !(1..=50).contains(&n)) {
            return Err("the suspect must be a rank from 1 to 50".into());
        }
        if self.runs.is_some_and(|n| !(1..=100).contains(&n)) {
            return Err("runs must be from 1 to 100".into());
        }
        if self.budget_minutes.is_some_and(|n| !(1..=240).contains(&n)) {
            return Err("the budget must be from 1 to 240 minutes".into());
        }
        Ok(())
    }
}

/// The reporter's `piwi` entry, relative to a `node_modules`.
const REPORTER_CLI: &str = "@piwitests/reporter/dist/cli/index.js";

/// The sidecar arguments of a lab session: `piwi flake <id>` and its options,
/// recorded as run from the desktop app. The id and the numbers are the only
/// values that come from the webview.
pub(crate) fn flake_lab_args(
    cli: &Path,
    test_case_id: u64,
    options: &FlakeLabOptions,
) -> Vec<String> {
    let mut args = vec![node_path(cli), "flake".into(), test_case_id.to_string()];
    if let Some(n) = options.suspect {
        args.extend(["--suspect".into(), n.to_string()]);
    } else if options.all {
        args.push("--all".into());
    }
    if let Some(n) = options.runs {
        args.extend(["--runs".into(), n.to_string()]);
    }
    if let Some(n) = options.budget_minutes {
        args.extend(["--budget".into(), format!("{n}m")]);
    }
    args.extend(["--source".into(), "desktop".into()]);
    args
}

/// The sidecar arguments of a flake-aware bisect step: the test's reproducing
/// arm alone, nothing saved, answered in `git bisect run` exit codes.
pub(crate) fn flake_bisect_args(cli: &Path, test_case_id: u64) -> Vec<String> {
    vec![
        node_path(cli),
        "flake".into(),
        "verify".into(),
        test_case_id.to_string(),
        "--bisect".into(),
        "--source".into(),
        "desktop".into(),
    ]
}

/// The sidecar arguments of an editor's lab job: `piwi flake` on the plan file
/// the shell wrote, with its results printed as JSON. `piwi flake` builds the
/// Playwright arguments from the plan, which this app's server validated.
pub(crate) fn lab_job_args(cli: &Path, plan_file: &Path) -> Vec<String> {
    vec![
        node_path(cli),
        "flake".into(),
        "--plan".into(),
        plan_file.to_string_lossy().into_owned(),
        "--json".into(),
    ]
}

/// The commit and the plan of an editor's lab job, read from its request as
/// the bundled server keeps it: a `flake-lab` request the window started.
pub(crate) fn parse_lab_job(
    request: &serde_json::Value,
) -> Result<(String, serde_json::Value), String> {
    if request.get("kind").and_then(|v| v.as_str()) != Some("flake-lab") {
        return Err("the request is not a Flake Lab job".into());
    }
    if request.get("status").and_then(|v| v.as_str()) != Some("running") {
        return Err("the job has not been started in the window".into());
    }
    let job = request.get("job").ok_or("the request carries no job")?;
    let commit = job
        .get("commit")
        .and_then(|v| v.as_str())
        .map(str::to_lowercase)
        .filter(|c| valid_sha(c))
        .ok_or("the job's commit is not a commit id")?;
    let plan = job
        .get("plan")
        .filter(|p| p.is_object())
        .cloned()
        .ok_or("the job carries no plan")?;
    Ok((commit, plan))
}

/// The report `piwi flake --json` printed: the JSON object its output ends
/// with. None when it printed none, as when it could not run.
pub(crate) fn parse_lab_report(stdout: &str) -> Option<serde_json::Value> {
    let start = if stdout.starts_with('{') {
        0
    } else {
        stdout.find("\n{")? + 1
    };
    let report: serde_json::Value = serde_json::from_str(stdout[start..].trim_end()).ok()?;
    report.is_object().then_some(report)
}

/// Where a lab job's plan file goes: beside the project's worktrees, in this
/// app's data dir, never inside a linked folder or a worktree.
pub(crate) fn lab_plan_path(root: &Path, project_id: &str, request_id: &str) -> PathBuf {
    root.join(project_id).join(format!("lab-{request_id}.json"))
}

/// The environment a reproduction, a bisect step and `piwi flake` run with, so
/// a run of an old commit reports to this app only, and colored output for
/// the tray ([`COLOR_ENV`]). This app's address and token win over a dashboard
/// named in the user's environment or a `.env` in the worktree.
/// `PIWI_DESKTOP_APP=prefer`, with the path of this app's discovery file
/// (`discovery`), has a reporter or a `piwi` that knows it take the address and
/// the token together from the file, before a server the Playwright config
/// names, outside CI. A reporter that predates `prefer` pairs a server its
/// config names with the token. `PIWI_DESKTOP_KEY=1` marks `PIWI_API_KEY` as
/// this app's token: a reporter or `piwi` that knows the marker sends it to
/// the address only after the server there proves it holds it.
pub(crate) fn flake_lab_env(
    server: &ServerInfo,
    discovery: Option<&Path>,
) -> Vec<(&'static str, String)> {
    vec![
        (
            "PIWI_DASHBOARD_URL",
            format!("http://127.0.0.1:{}", server.port),
        ),
        ("PIWI_API_KEY", server.token.clone()),
        ("PIWI_DESKTOP_APP", "prefer".into()),
        ("PIWI_DESKTOP_KEY", "1".into()),
        (
            "PIWI_DESKTOP_CONFIG",
            discovery
                .map(|path| path.to_string_lossy().into_owned())
                .unwrap_or_default(),
        ),
    ]
    .into_iter()
    .chain(COLOR_ENV.map(|(key, value)| (key, value.to_string())))
    .collect()
}

/// The environment a reproduction, a bisect step and `piwi flake` run with
/// ([`flake_lab_env`]), in a throwaway checkout of `commit` of the linked
/// folder `folder`, with its hub (`PIWI_RUN_CHANNEL`, `PIWI_RUN_REF`): the live
/// editor whose workspace holds the folder, which then owns its stops and shows
/// them as the reproduction's, else the bundled server, so its window and Piwi
/// Picker can follow, pause and step it ([`crate::runner::job_hub_env`]).
/// `attended`: whether a person attends the run (a reproduction), else its
/// failures go on at once (a bisect, a lab).
async fn lab_env_with_hub(
    app: &AppHandle,
    id: u32,
    attended: bool,
    folder: &Path,
    commit: &str,
) -> Vec<(&'static str, String)> {
    let discovery = app.try_state::<crate::DiscoveryFile>();
    let mut env = flake_lab_env(
        &server_info(app),
        discovery.as_ref().map(|file| file.0.as_path()),
    );
    env.extend(crate::runner::job_hub_env(app, id, attended, folder, commit).await);
    env
}

/// The environment a local test runs with: the reporter records the run's
/// origin (`desktop`, `reproduce`, `bisect`) and, when there is one, its
/// reference, which the window uses to find the run the reporter recorded.
pub(crate) fn origin_env(
    kind: &'static str,
    origin_ref: Option<&str>,
) -> Vec<(&'static str, String)> {
    let mut env = vec![("PIWI_ORIGIN", kind.to_string())];
    if let Some(reference) = origin_ref {
        env.push(("PIWI_ORIGIN_REF", reference.to_string()));
    }
    env
}

/// The branch of the run a job reproduces, and the branch that run targets. A
/// worktree checked out at a commit answers git with `HEAD`, so the job's runs
/// record these instead (`PIWI_BRANCH`, `PIWI_BASE_BRANCH`).
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct JobBranch {
    branch: Option<String>,
    base: Option<String>,
}

impl JobBranch {
    /// The window's names, each kept only when [`valid_branch`] reads it as a
    /// branch name (the job then runs and records no branch); a base branch
    /// counts only beside a branch.
    pub(crate) fn checked(branch: Option<String>, base: Option<String>) -> Self {
        let named = |value: Option<String>| value.filter(|name| valid_branch(name));
        let branch = named(branch);
        let base = named(base).filter(|_| branch.is_some());
        Self { branch, base }
    }

    /// The branch a Flake Lab plan names for the test's latest failure
    /// (`failureBranch`), left out when it is not a branch name.
    pub(crate) fn of_plan(plan: &serde_json::Value) -> Self {
        let branch = plan
            .get("failureBranch")
            .and_then(|v| v.as_str())
            .filter(|name| valid_branch(name))
            .map(str::to_string);
        Self { branch, base: None }
    }

    /// The environment that names it to the reporter.
    pub(crate) fn env(&self) -> Vec<(&'static str, String)> {
        let mut env = Vec::new();
        if let Some(branch) = &self.branch {
            env.push(("PIWI_BRANCH", branch.clone()));
        }
        if let Some(base) = &self.base {
            env.push(("PIWI_BASE_BRANCH", base.clone()));
        }
        env
    }
}

/// Whether `name` is a branch name as `git check-ref-format --branch` reads
/// one, by the rules of the dashboard's `ciRefProblem`: at most 255 bytes, not
/// `@` or `HEAD`, no space, ASCII control character or `~^:?*[\`, no `..`, `//` or
/// `@{`, no leading `-` or `/`, no trailing `/` or `.`, and no part between `/`
/// that starts with `.` or ends with `.lock`.
pub(crate) fn valid_branch(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && name != "@"
        && name != "HEAD"
        && !name.starts_with(['-', '/'])
        && !name.ends_with(['/', '.'])
        && !name.contains("..")
        && !name.contains("//")
        && !name.contains("@{")
        && !name
            .chars()
            .any(|c| c <= ' ' || c == '\u{7f}' || "~^:?*[\\".contains(c))
        && !name
            .split('/')
            .any(|part| part.starts_with('.') || part.ends_with(".lock"))
}

/// A run's origin reference: the failure cluster (or bug report) it was
/// launched for, else the reference the webview chose for it. A reference is
/// at most 200 letters, digits and `._:/#@-`, as the reporter keeps it.
pub(crate) fn origin_reference(
    id: Option<u64>,
    chosen: Option<String>,
) -> Result<Option<String>, String> {
    if let Some(id) = id {
        return Ok(Some(id.to_string()));
    }
    match chosen {
        None => Ok(None),
        Some(reference)
            if !reference.is_empty()
                && reference.len() <= 200
                && reference
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "._:/#@-".contains(c)) =>
        {
            Ok(Some(reference))
        }
        Some(_) => Err("invalid origin reference".into()),
    }
}

/// The `git bisect` subcommand for a flake-aware step's exit code: 0 good, 1
/// bad, 125 skip. Anything else means the step could not ask the dashboard,
/// which stops the bisect rather than guessing.
pub(crate) fn flake_step_verdict(code: Option<i32>) -> Result<&'static str, String> {
    match code {
        Some(0) => Ok("good"),
        Some(1) => Ok("bad"),
        Some(125) => Ok("skip"),
        Some(code) => Err(format!("piwi flake could not run this step (exit {code})")),
        None => Err("piwi flake stopped without an exit code".into()),
    }
}

/// The project and the commit of the test's latest failure, read from the
/// flake-plan response (`projectId`, `failureCommit`).
pub(crate) fn parse_flake_target(
    plan: &serde_json::Value,
) -> Result<(String, Option<String>), String> {
    let project = plan
        .get("projectId")
        .and_then(|v| v.as_u64())
        .ok_or("the local server sent no project for this test")?;
    let commit = plan
        .get("failureCommit")
        .and_then(|v| v.as_str())
        .map(|c| c.to_lowercase());
    Ok((project.to_string(), commit))
}

/// Whether `git status --porcelain` output lists any change.
pub(crate) fn is_dirty(porcelain: &str) -> bool {
    porcelain.lines().any(|l| !l.trim().is_empty())
}

/// The executable candidate names for a tool on this platform (Windows resolves
/// `.cmd`/`.exe` shims; POSIX uses the bare name).
fn tool_candidates(name: &str) -> Vec<String> {
    #[cfg(windows)]
    {
        vec![
            format!("{name}.cmd"),
            format!("{name}.exe"),
            name.to_string(),
        ]
    }
    #[cfg(not(windows))]
    {
        vec![name.to_string()]
    }
}

/// Find the first `candidates` entry that exists as a file in one of `dirs`, in
/// order. Pure so the resolution order is unit-testable without a real PATH.
pub(crate) fn resolve_tool_in(dirs: &[PathBuf], candidates: &[String]) -> Option<PathBuf> {
    for dir in dirs {
        for candidate in candidates {
            let p = dir.join(candidate);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

/// The directories searched for a user tool: `PATH`, then the well-known install
/// locations a GUI app on macOS does not inherit `PATH` for.
pub(crate) fn tool_search_dirs(app: &AppHandle) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    let home = app.path().home_dir().ok();
    for extra in [
        PathBuf::from("/usr/local/bin"),
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/bin"),
    ] {
        dirs.push(extra);
    }
    if let Some(home) = &home {
        dirs.push(home.join(".volta").join("bin"));
        // The active-version bin dirs under nvm, best-effort.
        if let Ok(entries) = std::fs::read_dir(home.join(".nvm").join("versions").join("node")) {
            for entry in entries.flatten() {
                dirs.push(entry.path().join("bin"));
            }
        }
    }
    #[cfg(windows)]
    {
        if let Some(pf) = std::env::var_os("ProgramFiles") {
            dirs.push(PathBuf::from(&pf).join("Git").join("cmd"));
            dirs.push(PathBuf::from(&pf).join("nodejs"));
        }
        if let Some(appdata) = std::env::var_os("APPDATA") {
            dirs.push(PathBuf::from(appdata).join("npm"));
        }
    }
    dirs
}

/// Resolve a user tool (`git`, `npm`, `pnpm`, `yarn`) to an absolute path, or
/// `None` when it is not installed anywhere the shell knows to look.
fn resolve_tool(app: &AppHandle, name: &str) -> Option<PathBuf> {
    resolve_tool_in(&tool_search_dirs(app), &tool_candidates(name))
}

// ── Worktree location + cwd validation ────────────────────────────────────────

/// The root under which every worktree is created: `<app data>/worktrees`. Never
/// inside a linked folder.
fn worktrees_root(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("worktrees");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// The prefix of a worktrees folder moved aside for deletion.
const DISCARDED_PREFIX: &str = "worktrees-discarded-";

/// Discard the worktrees an earlier launch left behind (a crash skips the
/// cleanup on quit). Called at startup, before any job can start: the folder is
/// moved aside at once, then deleted in the background together with any folder
/// an interrupted deletion left. A linked repository forgets the removed
/// worktrees at its next `git worktree prune`.
pub(crate) fn discard_leftover_worktrees(app_data_dir: &Path) {
    let root = app_data_dir.join("worktrees");
    if root.is_dir() {
        let aside = app_data_dir.join(format!("{DISCARDED_PREFIX}{}", &crate::random_hex_32()[..8]));
        let _ = std::fs::rename(&root, aside);
    }
    let Ok(entries) = std::fs::read_dir(app_data_dir) else {
        return;
    };
    let discarded: Vec<PathBuf> = entries
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().starts_with(DISCARDED_PREFIX))
        .map(|entry| entry.path())
        .collect();
    if !discarded.is_empty() {
        std::thread::spawn(move || {
            for dir in discarded {
                let _ = std::fs::remove_dir_all(dir);
            }
        });
    }
}

// ── Process-tree kill + cleanup (called from LocalRuns stop / kill_all) ─────────

/// Kill a child and the process tree it spawned (a test can start browsers and a
/// webServer). Best-effort: on Windows `taskkill /T /F`; on Unix the process and
/// its direct children (the browsers Playwright launches), then a SIGKILL sweep.
pub(crate) fn kill_child_tree(pid: u32) {
    #[cfg(windows)]
    {
        let _ = console_command("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .output();
    }
    #[cfg(not(windows))]
    {
        let pid = pid.to_string();
        // Children first so nothing is reparented away before we reach it.
        let _ = Command::new("pkill").args(["-TERM", "-P", &pid]).output();
        let _ = Command::new("kill").args(["-TERM", &pid]).output();
        let _ = Command::new("pkill").args(["-KILL", "-P", &pid]).output();
        let _ = Command::new("kill").args(["-KILL", &pid]).output();
    }
}

/// Reset any in-progress bisect and remove the worktree — once. Best-effort: the
/// app must exit cleanly even when git is gone or the worktree is already gone.
pub(crate) fn perform_cleanup(cleanup: &Cleanup, cleaned: &AtomicBool) {
    if cleaned.swap(true, Ordering::SeqCst) {
        return;
    }
    if cleanup.bisect {
        let _ = console_command(&cleanup.git)
            .args(["bisect", "reset"])
            .current_dir(&cleanup.worktree)
            .output();
    }
    let _ = console_command(&cleanup.git)
        .arg("-C")
        .arg(&cleanup.folder)
        .args(["worktree", "remove", "--force"])
        .arg(&cleanup.worktree)
        .output();
    let _ = console_command(&cleanup.git)
        .arg("-C")
        .arg(&cleanup.folder)
        .args(["worktree", "prune"])
        .output();
}

// ── git plumbing ──────────────────────────────────────────────────────────────

/// Run a git subcommand and capture its combined stdout+stderr; `Err` carries the
/// output when git exits non-zero.
fn git_capture(git: &Path, dir: &Path, args: &[&str]) -> Result<String, String> {
    let out = console_command(git)
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .map_err(|e| e.to_string())?;
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    if out.status.success() {
        Ok(text)
    } else {
        Err(text.trim().to_string())
    }
}

/// Whether the commit checked out in `worktree` holds the folder `sub`: a bisect step's checkout can leave a folder
/// the commit lacks on disk, holding files git does not track (`node_modules`, an env file).
fn holds_folder(git: &Path, worktree: &Path, sub: &Path) -> bool {
    if sub.as_os_str().is_empty() {
        return true;
    }
    let path: Vec<String> = sub.iter().map(|part| part.to_string_lossy().into_owned()).collect();
    console_command(git)
        .arg("-C")
        .arg(worktree)
        .args(["cat-file", "-e", &format!("HEAD:{}", path.join("/"))])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// Whether a commit is known to the repository at `folder`.
fn commit_exists(git: &Path, folder: &Path, sha: &str) -> bool {
    console_command(git)
        .arg("-C")
        .arg(folder)
        .args(["cat-file", "-e", &format!("{sha}^{{commit}}")])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

// ── Emitting ──────────────────────────────────────────────────────────────────

fn emit(app: &AppHandle, payload: RunEventPayload) {
    let _ = app.emit(RUN_EVENT, &payload);
}

fn emit_line(app: &AppHandle, id: u32, kind: &'static str, text: impl Into<String>) {
    emit(app, RunEventPayload::line(id, kind, text.into()));
}

// ── Install / browser / test phases (streaming) ───────────────────────────────

/// A command for a console program (git, a package manager, `taskkill`) that opens no console window: the app is a
/// Windows GUI program, from which each console program would otherwise open one, and closing that window ends it.
fn console_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt as _;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

/// The `PATH` a command run in `folder` gets: each `node_modules/.bin` from `folder` up to the root, nearest
/// first, as npm puts them before a script, then `dirs`, the directories the shell searches for a user tool. A
/// `webServer` command then finds `vite`, `next` or `npm`, and a package manager's `#!/usr/bin/env node` finds
/// `node`. A login shell's own additions (a version manager's shims) are not read. `None` when no directory can
/// be joined into one.
pub(crate) fn run_path(folder: &Path, dirs: &[PathBuf]) -> Option<String> {
    let mut all: Vec<PathBuf> = folder
        .ancestors()
        .map(|dir| dir.join("node_modules").join(".bin"))
        .filter(|bin| bin.is_dir())
        .collect();
    for dir in dirs {
        if !all.contains(dir) {
            all.push(dir.clone());
        }
    }
    std::env::join_paths(all)
        .ok()
        .map(|joined| joined.to_string_lossy().into_owned())
}

/// Whether `path` is a symbolic link itself, without following it.
pub(crate) fn is_link(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .map(|meta| meta.file_type().is_symlink())
        .unwrap_or(false)
}

/// Remove the link at `path`, never what it points to.
pub(crate) fn remove_link(path: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        std::fs::remove_dir(path).or_else(|_| std::fs::remove_file(path))
    }
    #[cfg(not(windows))]
    {
        std::fs::remove_file(path)
    }
}

/// Whether `folder` is the root of a workspace: its `package.json` names `workspaces`, or a
/// `pnpm-workspace.yaml` sits beside it. Its `node_modules` links the workspace's own packages to their
/// folders in that checkout, so another checkout cannot borrow it.
pub(crate) fn declares_workspaces(folder: &Path) -> bool {
    if folder.join("pnpm-workspace.yaml").is_file() {
        return true;
    }
    std::fs::read_to_string(folder.join("package.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .is_some_and(|manifest| manifest.get("workspaces").is_some())
}

/// `PATH` for a test run spawned in `folder` (`run_path`), as an environment entry; none when it cannot be joined.
pub(crate) fn run_path_env(app: &AppHandle, folder: &Path) -> Vec<(String, String)> {
    run_path(folder, &tool_search_dirs(app))
        .map(|path| vec![("PATH".to_string(), path)])
        .unwrap_or_default()
}

/// Symlink the linked folder's `node_modules` into the worktree, the cheap path
/// when the lockfile is unchanged; on Windows a directory symlink, which needs
/// Developer Mode or an administrator, else the step installs. A link already
/// there is that same one.
fn link_node_modules(folder: &Path, worktree: &Path) -> Result<(), String> {
    let src = folder.join("node_modules");
    let dst = worktree.join("node_modules");
    if is_link(&dst) {
        return Ok(());
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_dir(&src, &dst).map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        std::os::unix::fs::symlink(&src, &dst).map_err(|e| e.to_string())
    }
}

/// The `node_modules` links a job borrowed in `worktree` from the checkout at
/// `root` ([`link_node_modules`]): one in `sub`, the linked folder's place, or
/// in a folder above it up to the root, that points at the checkout's
/// `node_modules` of the same folder.
pub(crate) fn borrowed_links(root: &Path, worktree: &Path, sub: &Path) -> Vec<PathBuf> {
    sub.ancestors()
        .map(|rel| (worktree.join(rel).join("node_modules"), root.join(rel).join("node_modules")))
        .filter(|(link, target)| is_link(link) && std::fs::read_link(link).is_ok_and(|to| &to == target))
        .map(|(link, _)| link)
        .collect()
}

/// Install dependencies in the worktree of the repository at `root`, in the
/// folder that holds the lockfile ([`install_folder`], from `sub`, the linked
/// folder's place). Every link an earlier step borrowed goes first
/// ([`borrowed_links`]). Prefers linking the checkout's `node_modules` of that
/// folder when the lockfile is byte-identical; otherwise runs the package
/// manager the lockfile names. Returns whether the step succeeded.
fn install_worktree(
    app: &AppHandle,
    id: u32,
    root: &Path,
    worktree: &Path,
    sub: &Path,
    stop: &AtomicBool,
) -> bool {
    // This step's lockfile may sit in another folder than the last one's: an install there would run with a borrowed
    // link in its tree, writing through it into the checkout's own `node_modules`, and a test would read the checkout's.
    for link in borrowed_links(root, worktree, sub) {
        if let Err(e) = remove_link(&link) {
            emit_line(
                app,
                id,
                "error",
                format!("Could not remove the borrowed {} link ({e}): not installing.", link.display()),
            );
            return false;
        }
    }
    let rel = install_folder(worktree, sub);
    let (folder, worktree) = (root.join(&rel), worktree.join(&rel));
    let (folder, worktree) = (folder.as_path(), worktree.as_path());
    let pm = detect_package_manager(worktree);
    let lockfile = pm.lockfile();
    let folder_lock = folder.join(lockfile);
    let worktree_lock = worktree.join(lockfile);
    let folder_modules = folder.join("node_modules").is_dir();
    let worktree_modules = worktree.join("node_modules");

    // The checkout's `node_modules` is borrowed only when nothing is installed there yet, and never a workspace root's:
    // it links its packages to the checkout's own folders, which a step at another commit must not run.
    let installed_here = worktree_modules.exists() && !is_link(&worktree_modules);
    if folder_modules
        && !installed_here
        && !declares_workspaces(folder)
        && files_equal(&folder_lock, &worktree_lock)
    {
        match link_node_modules(folder, worktree) {
            Ok(()) => {
                emit_line(
                    app,
                    id,
                    "stdout",
                    format!("Linked node_modules ({lockfile} unchanged)."),
                );
                return true;
            }
            Err(e) => emit_line(
                app,
                id,
                "stderr",
                format!("Could not link node_modules ({e}); installing."),
            ),
        }
    }

    // An install through a link would write where it points: the link goes first.
    if is_link(&worktree_modules) {
        if let Err(e) = remove_link(&worktree_modules) {
            emit_line(app, id, "error", format!("Could not remove the node_modules link ({e}): not installing through it."));
            return false;
        }
    }
    let (tool, tool_args) = pm.install_command();
    let Some(bin) = resolve_tool(app, tool) else {
        emit_line(app, id, "error", format!("`{tool}` was not found — install it, or open the linked folder and install dependencies there."));
        return false;
    };
    emit_line(app, id, "stdout", format!("{tool} {}", tool_args.join(" ")));
    run_std_streaming(app, id, &bin, tool_args, worktree, stop)
        .map(|code| code == 0)
        .unwrap_or(false)
}

/// Install the browser the failure ran on, only when it is not already in
/// Playwright's cache. Uses the worktree's own Playwright CLI via the sidecar.
async fn ensure_browser(
    app: &AppHandle,
    id: u32,
    worktree: &Path,
    cli: &Path,
    browser: Option<&str>,
) -> bool {
    let Some(browser) = browser else {
        return true; // Unknown browser — the run installs on demand.
    };
    if browser_cached(app, browser) {
        emit_line(app, id, "stdout", format!("{browser} already installed."));
        return true;
    }
    emit_line(app, id, "stdout", format!("Installing {browser}…"));
    let args = vec![node_path(cli), "install".into(), browser.to_string()];
    run_sidecar_streaming(app, id, None, worktree, args, &[], &[])
        .await
        .map(|code| code == 0)
        .unwrap_or(false)
}

/// A rough check for a browser already in Playwright's per-user cache, so the
/// slow `playwright install` is skipped when it is present.
fn browser_cached(app: &AppHandle, browser: &str) -> bool {
    let Some(home) = app.path().home_dir().ok() else {
        return false;
    };
    #[cfg(target_os = "macos")]
    let cache = home.join("Library").join("Caches").join("ms-playwright");
    #[cfg(target_os = "windows")]
    let cache = home.join("AppData").join("Local").join("ms-playwright");
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    let cache = home.join(".cache").join("ms-playwright");
    std::fs::read_dir(&cache)
        .map(|entries| {
            entries.flatten().any(|e| {
                e.file_name()
                    .to_string_lossy()
                    .to_lowercase()
                    .starts_with(browser)
            })
        })
        .unwrap_or(false)
}

/// Spawn a std process, stream its output as run events, record its pid for stop,
/// and return its exit code. Blocks the calling task until the process exits.
fn run_std_streaming(
    app: &AppHandle,
    id: u32,
    bin: &Path,
    args: &[&str],
    dir: &Path,
    stop: &AtomicBool,
) -> Option<i32> {
    if stop.load(Ordering::SeqCst) {
        return None;
    }
    let mut child = match console_command(bin)
        .args(args)
        .current_dir(dir)
        .envs(run_path_env(app, dir))
        .envs(COLOR_ENV)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            emit_line(app, id, "error", e.to_string());
            return None;
        }
    };
    record_child(
        app,
        id,
        Some(JobChild {
            pid: child.id(),
            interruptible: false,
        }),
    );

    if let Some(out) = child.stdout.take() {
        let app = app.clone();
        let reader = BufReader::new(out);
        std::thread::spawn(move || {
            for line in reader.lines().map_while(Result::ok) {
                emit_line(&app, id, "stdout", line);
            }
        });
    }
    if let Some(err) = child.stderr.take() {
        let app = app.clone();
        let reader = BufReader::new(err);
        std::thread::spawn(move || {
            for line in reader.lines().map_while(Result::ok) {
                emit_line(&app, id, "stderr", line);
            }
        });
    }
    let code = child.wait().ok().and_then(|s| s.code());
    record_child(app, id, None);
    code
}

/// Spawn the Node sidecar (browser install or the test), stream its output, record
/// its pid for stop, and return its exit code.
async fn run_sidecar_streaming(
    app: &AppHandle,
    id: u32,
    cli: Option<&Path>,
    worktree: &Path,
    node_args: Vec<String>,
    env: &[(&'static str, String)],
    variables: &[(String, String)],
) -> Option<i32> {
    let _ = cli; // node_args already carry the resolved CLI path
    run_sidecar(app, id, worktree, node_args, env, variables, false)
        .await
        .0
}

/// Spawn the Node sidecar, stream its output, record its pid for stop, and
/// return its exit code, with its standard output when `keep_stdout` is set.
async fn run_sidecar(
    app: &AppHandle,
    id: u32,
    worktree: &Path,
    node_args: Vec<String>,
    env: &[(&'static str, String)],
    variables: &[(String, String)],
    keep_stdout: bool,
) -> (Option<i32>, String) {
    let mut stdout = String::new();
    let command = match app.shell().sidecar(crate::NODE_SIDECAR) {
        Ok(c) => c
            .args(node_args)
            .current_dir(worktree)
            .envs(variables.iter().cloned())
            .envs(run_path_env(app, worktree))
            .envs(COLOR_ENV)
            .envs(env.iter().map(|(k, v)| (k.to_string(), v.clone()))),
        Err(e) => {
            emit_line(app, id, "error", e.to_string());
            return (None, stdout);
        }
    };
    let (mut rx, child) = match command.spawn() {
        Ok(pair) => pair,
        Err(e) => {
            emit_line(app, id, "error", e.to_string());
            return (None, stdout);
        }
    };
    record_child(
        app,
        id,
        Some(JobChild {
            pid: child.pid(),
            interruptible: true,
        }),
    );
    let mut code = None;
    while let Some(event) = rx.recv().await {
        match event {
            CommandEvent::Stdout(line) => {
                let text = String::from_utf8_lossy(&line).trim_end().to_string();
                if keep_stdout {
                    stdout.push_str(&text);
                    stdout.push('\n');
                }
                emit_line(app, id, "stdout", text)
            }
            CommandEvent::Stderr(line) => emit_line(
                app,
                id,
                "stderr",
                String::from_utf8_lossy(&line).trim_end().to_string(),
            ),
            CommandEvent::Error(err) => emit_line(app, id, "error", err),
            CommandEvent::Terminated(status) => {
                code = status.code;
                break;
            }
            _ => {}
        }
    }
    record_child(app, id, None);
    (code, stdout)
}

/// Record (or clear) the child currently running for a job, so stop and
/// app-quit reach exactly what is live.
fn record_child(app: &AppHandle, id: u32, child: Option<JobChild>) {
    if let Some(runs) = app.try_state::<LocalRuns>() {
        runs.set_job_child(id, child);
    }
}

// ── Commands ──────────────────────────────────────────────────────────────────

/// Where a linked folder sits in its git repository: the repository's root, and
/// the folder's path relative to it, empty at the root. A job checks out the
/// root and runs Playwright in the same folder of its worktree ([`run_folder`]).
pub(crate) struct RepoPlace {
    pub root: PathBuf,
    pub sub: PathBuf,
}

/// Where `folder` sits in its git repository, as `git rev-parse --show-toplevel
/// --show-prefix` says. An error for a folder in no project's repository below
/// `home` ([`crate::folder_search::git_root_below`]), and git's own message when
/// it cannot read the repository.
pub(crate) fn repo_place(git: &Path, folder: &Path, home: Option<&Path>) -> Result<RepoPlace, String> {
    const NO_REPO: &str = "the linked folder is in no git repository: a reproduction, a bisect and the lab check out \
                           its commits";
    if crate::folder_search::git_root_below(folder, home).is_none() {
        return Err(NO_REPO.into());
    }
    let out = console_command(git)
        .arg("-C")
        .arg(folder)
        .args(["rev-parse", "--show-toplevel", "--show-prefix"])
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        let said = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if said.is_empty() || said.contains("not a git repository") {
            NO_REPO.into()
        } else {
            said
        });
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut lines = stdout.lines();
    let root = lines.next().filter(|line| !line.is_empty()).ok_or(NO_REPO)?;
    let sub: PathBuf = lines
        .next()
        .unwrap_or_default()
        .split('/')
        .filter(|part| !part.is_empty())
        .collect();
    if sub.components().any(|part| !matches!(part, Component::Normal(_))) {
        return Err(NO_REPO.into());
    }
    Ok(RepoPlace {
        root: PathBuf::from(root),
        sub,
    })
}

/// Resolve the linked folder for a project, checking it is on disk and in a git
/// repository: the folder, git, and where the folder sits in its repository.
fn resolve_repo(app: &AppHandle, project_id: &str) -> Result<(PathBuf, PathBuf, RepoPlace), String> {
    if !crate::runner::valid_project_id(project_id) {
        return Err("invalid project id".into());
    }
    let record = linked_folder(app, project_id).ok_or("no folder is linked to this project")?;
    let folder = PathBuf::from(&record.path);
    if !folder.is_dir() {
        return Err("the linked folder no longer exists — pick it again".into());
    }
    let git = resolve_tool(app, "git").ok_or("git was not found — install it and try again")?;
    let place = repo_place(&git, &folder, crate::folder_search::home_folder().as_deref())?;
    Ok((folder, git, place))
}

/// The folder of `worktree` the linked folder is (`sub`, [`RepoPlace`]), where
/// a job runs Playwright; none, said, when the commit checked out has no such folder.
fn run_folder(app: &AppHandle, id: u32, worktree: &Path, sub: &Path) -> Option<PathBuf> {
    let dir = worktree.join(sub);
    if dir.is_dir() {
        return Some(dir);
    }
    emit_line(
        app,
        id,
        "error",
        format!("This commit has no {} folder, where the linked folder sits in the repository.", sub.display()),
    );
    None
}

/// Prepare job `id`'s worktree of `commit` under the worktrees dir. Returns the
/// worktree path.
fn add_worktree(
    app: &AppHandle,
    git: &Path,
    folder: &Path,
    project_id: &str,
    commit: &str,
    id: u32,
) -> Result<PathBuf, String> {
    add_worktree_in(&worktrees_root(app)?, git, folder, project_id, "", commit, id)
}

/// Where job `id` checks out `commit`: `<root>/<project>/<prefix><short sha>-<id>`.
/// One folder per job, so jobs at the same commit never share or remove each
/// other's worktree.
pub(crate) fn job_worktree_path(
    root: &Path,
    project_id: &str,
    prefix: &str,
    commit: &str,
    id: u32,
) -> PathBuf {
    root.join(project_id)
        .join(format!("{prefix}{}-{id}", &commit[..commit.len().min(12)]))
}

/// Prepare job `id`'s worktree of `commit` ([`job_worktree_path`]), detached,
/// from the repository at `folder`. The folder's HEAD, index and working files
/// are left as they are.
pub(crate) fn add_worktree_in(
    root: &Path,
    git: &Path,
    folder: &Path,
    project_id: &str,
    prefix: &str,
    commit: &str,
    id: u32,
) -> Result<PathBuf, String> {
    if !crate::runner::valid_project_id(project_id) {
        return Err("invalid project id".into());
    }
    if !commit_exists(git, folder, commit) {
        return Err(format!(
            "commit {} is unknown to the linked repository — run `git fetch` in it first.",
            &commit[..commit.len().min(12)]
        ));
    }
    let worktree = job_worktree_path(root, project_id, prefix, commit, id);
    // Run ids restart at each launch: a folder already there is a leftover of
    // an earlier launch, which no running job owns, and it blocks `add`.
    if worktree.exists() {
        let _ = console_command(git)
            .arg("-C")
            .arg(folder)
            .args(["worktree", "remove", "--force"])
            .arg(&worktree)
            .output();
        let _ = std::fs::remove_dir_all(&worktree);
    }
    if let Some(parent) = worktree.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    git_capture(
        git,
        folder,
        &[
            "worktree",
            "add",
            "--detach",
            &worktree.to_string_lossy(),
            commit,
        ],
    )?;
    Ok(worktree)
}

/// Reproduce the failing test(s) end to end in a throwaway worktree of `commit`:
/// checkout · install · browser · test, for `environment` when the window names
/// one. Returns a run id; progress streams as `piwi:local-run` events. The
/// user's checkout is never touched.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn desktop_reproduce_here(
    app: AppHandle,
    project_id: String,
    commit: String,
    args: Vec<String>,
    browser: Option<String>,
    cluster_id: Option<u64>,
    origin_ref: Option<String>,
    environment: Option<EnvironmentPick>,
    branch: Option<String>,
    base_branch: Option<String>,
) -> Result<u32, String> {
    validate_args(&args)?;
    if !valid_sha(&commit) {
        return Err("invalid commit".into());
    }
    let origin_ref = origin_reference(cluster_id, origin_ref)?;
    let job_branch = JobBranch::checked(branch, base_branch);
    let (folder, git, place) = resolve_repo(&app, &project_id)?;
    let settings =
        crate::environments::read_settings_for_run(&app, &project_id, environment).await?;
    // An own `-G` the environment cannot keep refuses the reproduction here, before its worktree.
    settings.args(args.clone())?;

    let state = app.state::<LocalRuns>();
    let id = state.allocate_id();
    let stop = Arc::new(AtomicBool::new(false));
    let cleaned = Arc::new(AtomicBool::new(false));
    let worktree = add_worktree(&app, &git, &place.root, &project_id, &commit, id)?;
    state.label(id, crate::runner::run_label("the reproduction", &folder));
    state.register_job(
        id,
        Job {
            stop: stop.clone(),
            child: Arc::new(Mutex::new(None)),
            cleanup: Cleanup {
                git: git.clone(),
                folder: place.root.clone(),
                worktree: worktree.clone(),
                bisect: false,
            },
            cleaned: cleaned.clone(),
        },
    );

    tauri::async_runtime::spawn(async move {
        let code = reproduce_driver(
            &app,
            id,
            &folder,
            &place,
            &worktree,
            &commit,
            &args,
            browser.as_deref(),
            origin_ref.as_deref(),
            &job_branch,
            &settings,
            &stop,
        )
        .await;
        finish_job(&app, id, &git, &place.root, &worktree, false, &cleaned, code);
    });
    Ok(id)
}

#[allow(clippy::too_many_arguments)]
async fn reproduce_driver(
    app: &AppHandle,
    id: u32,
    folder: &Path,
    place: &RepoPlace,
    worktree: &Path,
    commit: &str,
    args: &[String],
    browser: Option<&str>,
    origin_ref: Option<&str>,
    job_branch: &JobBranch,
    settings: &RunSettings,
    stop: &AtomicBool,
) -> Option<i32> {
    emit(app, RunEventPayload::phase(id, "checkout"));
    emit_line(
        app,
        id,
        "stdout",
        "Worktree ready — your checkout is untouched.",
    );
    emit_line(
        app,
        id,
        "stdout",
        "The commit's own Playwright version is used — not the run's pin.",
    );
    let dir = run_folder(app, id, worktree, &place.sub)?;

    emit(app, RunEventPayload::phase(id, "install"));
    if stop.load(Ordering::SeqCst) || !install_worktree(app, id, &place.root, worktree, &place.sub, stop) {
        return None;
    }
    if !place_env_file(app, id, folder, &dir, settings, None) {
        return None;
    }
    if stop.load(Ordering::SeqCst) || !selects_a_test(app, id, &dir, args, settings).await {
        return None;
    }
    let mut env = origin_env("reproduce", origin_ref);
    env.extend(job_branch.env());
    let attended = crate::hub_env::attended_args(args);
    let job = (folder, commit);
    run_test_phase(app, id, &dir, job, args, browser, &env, settings, stop, attended).await
}

/// For a protected environment, whether the reproduction's filters select a test once kept to its required tags: a
/// `--list` of the worktree's Playwright in `dir`, the linked folder's place, with the same arguments, run variables
/// and environment. When none is selected, or the tests cannot be listed, it says so and the reproduction stops before
/// its test phase, with no verdict. True for any other environment.
async fn selects_a_test(
    app: &AppHandle,
    id: u32,
    dir: &Path,
    args: &[String],
    settings: &RunSettings,
) -> bool {
    let Some(environment) = settings.environment.as_ref().filter(|environment| environment.protected) else {
        return true;
    };
    let Some(cli) = resolve_playwright_cli(dir) else {
        emit_line(app, id, "error", "No Playwright installation found in the worktree.");
        return false;
    };
    let cwd = crate::runner::playwright_folder(dir);
    let mut list_args = vec![
        node_path(&cli),
        "test".to_string(),
        "--list".to_string(),
        "--reporter=json".to_string(),
        "--pass-with-no-tests".to_string(),
    ];
    match settings.args(crate::spec_filter::anchored_filters(&cwd, args, cfg!(windows))) {
        Ok(args) => list_args.extend(args),
        Err(e) => {
            emit_line(app, id, "error", &e);
            return false;
        }
    }
    let listed = match app.shell().sidecar(crate::NODE_SIDECAR) {
        Ok(command) => {
            command
                .args(list_args)
                .current_dir(dir)
                .envs(settings.envs())
                .envs(run_path_env(app, dir))
                .env("NO_COLOR", "1")
                .output()
                .await
        }
        Err(e) => {
            emit_line(app, id, "error", e.to_string());
            return false;
        }
    };
    let stdout = listed
        .map(|output| String::from_utf8_lossy(&output.stdout).into_owned())
        .unwrap_or_default();
    let tags = environment.required_tags.join(", ");
    match crate::environments::listed_tests(&stdout) {
        Some(listed) if listed.count > 0 => true,
        Some(listed) if listed.error.is_none() => {
            emit_line(
                app,
                id,
                "error",
                format!(
                    "None of these tests carries a required tag of {} ({tags}): nothing runs against a protected environment.",
                    environment.name
                ),
            );
            false
        }
        Some(listed) => {
            emit_line(
                app,
                id,
                "error",
                format!(
                    "The tests could not be listed to check the required tags of {}: {}",
                    environment.name,
                    listed.error.unwrap_or_default()
                ),
            );
            false
        }
        None => {
            emit_line(
                app,
                id,
                "error",
                format!(
                    "The tests could not be listed to check the required tags of {}.",
                    environment.name
                ),
            );
            false
        }
    }
}

/// Copy the env file of the environment a job runs for from the linked folder `folder` into `dir`, the linked folder's
/// place in its worktree, before its test runs ([`crate::environments::copy_env_file`]), and say what it did. False
/// when the copy is refused, which stops the job; a file the linked folder lacks is said, and the job goes on without
/// it. For a bisect, `tracked` is git and the range `good..bad` it checks out: a name a commit of the range tracks is
/// not copied, since a checkout would replace or remove the copy, and the job goes on with what each commit holds.
fn place_env_file(
    app: &AppHandle,
    id: u32,
    folder: &Path,
    dir: &Path,
    settings: &RunSettings,
    tracked: Option<(&Path, &str, &str)>,
) -> bool {
    let Some(name) = settings
        .environment
        .as_ref()
        .and_then(|environment| environment.env_file.as_deref())
    else {
        return true;
    };
    if let Some((git, good, bad)) = tracked {
        if tracked_in_range(git, dir, good, bad, name) {
            emit_line(
                app,
                id,
                "stdout",
                format!("{name} is tracked at a commit of the bisect: it is not copied, and each step reads the one its commit holds."),
            );
            return true;
        }
    }
    match crate::environments::copy_env_file(folder, dir, name) {
        Ok(EnvFileCopy::Copied) => {
            emit_line(
                app,
                id,
                "stdout",
                format!("{name} copied from the linked folder into the worktree."),
            );
            true
        }
        Ok(EnvFileCopy::Kept) => {
            emit_line(
                app,
                id,
                "stdout",
                format!("The checkout holds its own {name}: the run reads that one."),
            );
            true
        }
        Ok(EnvFileCopy::Missing) => {
            emit_line(
                app,
                id,
                "stderr",
                format!("The linked folder has no {name}: the run goes without it."),
            );
            true
        }
        Err(e) => {
            emit_line(app, id, "error", e);
            false
        }
    }
}

/// Whether a commit of `good..bad` adds, changes or removes `name` in `dir`, a folder of the worktree: git would replace
/// or delete a copy of it as the bisect checks the commits out. A git that cannot answer counts as tracked.
fn tracked_in_range(git: &Path, dir: &Path, good: &str, bad: &str, name: &str) -> bool {
    let range = format!("{good}..{bad}");
    git_capture(git, dir, &["log", "--format=", "--name-only", &range, "--", name])
        .map(|out| !out.trim().is_empty())
        .unwrap_or(true)
}

/// The browser + test phases shared by reproduce and each bisect step, in
/// `dir`, the linked folder's place in the worktree; the test runs with
/// [`flake_lab_env`], reporting to this app, `env`, and the run variables and
/// the environment of `settings`. `job`: the linked folder and the commit the
/// worktree checks out, which pick its hub. `attended`: whether a person
/// attends the run (a reproduction, not a bisect).
#[allow(clippy::too_many_arguments)]
async fn run_test_phase(
    app: &AppHandle,
    id: u32,
    dir: &Path,
    job: (&Path, &str),
    args: &[String],
    browser: Option<&str>,
    env: &[(&'static str, String)],
    settings: &RunSettings,
    stop: &AtomicBool,
    attended: bool,
) -> Option<i32> {
    let cli = resolve_playwright_cli(dir)?;

    emit(app, RunEventPayload::phase(id, "browser"));
    if stop.load(Ordering::SeqCst) || !ensure_browser(app, id, dir, &cli, browser).await {
        return None;
    }

    emit(app, RunEventPayload::phase(id, "test"));
    if stop.load(Ordering::SeqCst) {
        return None;
    }
    let mut node_args = vec![node_path(&cli), "test".to_string()];
    let cwd = crate::runner::playwright_folder(dir);
    match settings.args(crate::spec_filter::anchored_filters(&cwd, args, cfg!(windows))) {
        Ok(args) => node_args.extend(args),
        Err(e) => {
            emit_line(app, id, "error", &e);
            return None;
        }
    }
    let mut env_with_app = lab_env_with_hub(app, id, attended, job.0, job.1).await;
    env_with_app.extend_from_slice(env);
    run_sidecar_streaming(app, id, Some(&cli), dir, node_args, &env_with_app, &settings.envs()).await
}

/// Drive a git bisect over the window `good..bad` in a throwaway worktree, step by
/// step, naming the first bad commit, for `environment` when the window names
/// one. Returns a run id; progress streams as `piwi:local-run` events.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn desktop_bisect_here(
    app: AppHandle,
    project_id: String,
    good: String,
    bad: String,
    args: Vec<String>,
    browser: Option<String>,
    flake_test_case_id: Option<u64>,
    cluster_id: Option<u64>,
    origin_ref: Option<String>,
    environment: Option<EnvironmentPick>,
    branch: Option<String>,
    base_branch: Option<String>,
) -> Result<u32, String> {
    validate_args(&args)?;
    if !valid_sha(&good) || !valid_sha(&bad) {
        return Err("invalid commit".into());
    }
    let origin_ref = origin_reference(cluster_id, origin_ref)?;
    let job_branch = JobBranch::checked(branch, base_branch);
    let (folder, git, place) = resolve_repo(&app, &project_id)?;
    let settings = crate::environments::read_run_settings(&app, &project_id, environment).await?;
    settings.refuse_protected(
        "A bisect",
        "a test without a required tag would leave each step with no test to judge it",
    )?;
    if !commit_exists(&git, &folder, &good) || !commit_exists(&git, &folder, &bad) {
        return Err(format!(
            "one of the commits is unknown to the linked repository — run `git fetch {}` in it first.",
            &bad[..bad.len().min(12)]
        ));
    }
    // The good commit must be an ancestor of the bad one for a bisect to make sense.
    let ancestor = console_command(&git)
        .arg("-C")
        .arg(&folder)
        .args(["merge-base", "--is-ancestor", &good, &bad])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    if !ancestor {
        return Err("the last green commit is not an ancestor of the failing commit — the window does not make sense for a bisect.".into());
    }

    let state = app.state::<LocalRuns>();
    let id = state.allocate_id();
    let stop = Arc::new(AtomicBool::new(false));
    let cleaned = Arc::new(AtomicBool::new(false));
    let worktree = add_worktree(&app, &git, &place.root, &project_id, &bad, id)?;
    state.label(id, crate::runner::run_label("the bisect", &folder));
    state.register_job(
        id,
        Job {
            stop: stop.clone(),
            child: Arc::new(Mutex::new(None)),
            cleanup: Cleanup {
                git: git.clone(),
                folder: place.root.clone(),
                worktree: worktree.clone(),
                bisect: true,
            },
            cleaned: cleaned.clone(),
        },
    );

    tauri::async_runtime::spawn(async move {
        let code = bisect_driver(
            &app,
            id,
            &git,
            &worktree,
            &folder,
            &place,
            &good,
            &bad,
            &args,
            browser.as_deref(),
            flake_test_case_id,
            origin_ref.as_deref(),
            &job_branch,
            &settings,
            &stop,
        )
        .await;
        finish_job(&app, id, &git, &place.root, &worktree, true, &cleaned, code);
    });
    Ok(id)
}

#[allow(clippy::too_many_arguments)]
async fn bisect_driver(
    app: &AppHandle,
    id: u32,
    git: &Path,
    worktree: &Path,
    folder: &Path,
    place: &RepoPlace,
    good: &str,
    bad: &str,
    args: &[String],
    browser: Option<&str>,
    // A flake-aware bisect asks `piwi flake verify --bisect` for this test at each step.
    flake: Option<u64>,
    origin_ref: Option<&str>,
    job_branch: &JobBranch,
    settings: &RunSettings,
    stop: &AtomicBool,
) -> Option<i32> {
    emit(app, RunEventPayload::phase(id, "bisect"));
    if let Some(test_case_id) = flake {
        emit_line(
            app,
            id,
            "stdout",
            format!("Each step runs the Flake Lab arm that reproduced test {test_case_id}: bad on a failure with the same error as in CI, good after enough clean runs."),
        );
    }
    let dir = run_folder(app, id, worktree, &place.sub)?;
    // An untracked file stays in the worktree as the bisect checks out each commit.
    if !place_env_file(app, id, folder, &dir, settings, Some((git, good, bad))) {
        return None;
    }
    let start = git_capture(git, worktree, &["bisect", "start", bad, good]);
    let mut output = match start {
        Ok(text) => text,
        Err(e) => {
            emit_line(app, id, "error", e);
            return None;
        }
    };

    let mut step: u32 = 0;
    loop {
        if stop.load(Ordering::SeqCst) {
            return None;
        }
        if let Some(sha) = parse_first_bad(&output) {
            let first_bad = describe_commit(git, worktree, &sha);
            crate::runner::emit_verdict(
                app,
                RunEventPayload::bisect(
                    id,
                    BisectEvent {
                        event: "result",
                        step: None,
                        steps_estimate: None,
                        sha: None,
                        verdict: None,
                        first_bad: Some(first_bad),
                    },
                ),
            );
            return Some(0);
        }
        let Some(progress) = parse_bisect_progress(&output) else {
            emit_line(app, id, "error", "Could not read git bisect progress.");
            return None;
        };
        step += 1;
        let candidate = progress.sha.clone();
        emit(
            app,
            RunEventPayload::bisect(
                id,
                BisectEvent {
                    event: "step",
                    step: Some(step),
                    steps_estimate: Some(step + progress.steps_remaining),
                    sha: candidate.clone(),
                    verdict: None,
                    first_bad: None,
                },
            ),
        );

        // The linked folder may be missing at a commit of the window, which is then skipped.
        let present = holds_folder(git, worktree, &place.sub);
        if !present {
            emit_line(app, id, "stderr", format!("This commit has no {} folder: skipped.", place.sub.display()));
        }
        // Install can change inside the window, so re-check the lockfile each step.
        let installed = present && install_worktree(app, id, &place.root, worktree, &place.sub, stop);
        let browser_ok =
            installed && ensure_browser_for_step(app, id, &dir, browser, stop).await;
        // The sub-command that judges this commit — `skip` when it cannot be
        // built or tested, otherwise `good`/`bad` from the test's exit code. Each
        // advances the bisect and prints the next candidate, which becomes the
        // output the loop reads next.
        let verdict = if !installed || !browser_ok {
            "skip"
        } else if let Some(test_case_id) = flake {
            let at = candidate.as_deref().unwrap_or_default();
            let code = run_flake_step(app, id, folder, &dir, at, test_case_id, job_branch, &settings.envs(), stop).await;
            if stop.load(Ordering::SeqCst) {
                return None;
            }
            match flake_step_verdict(code) {
                Ok(verdict) => verdict,
                Err(e) => {
                    emit_line(app, id, "error", e);
                    return None;
                }
            }
        } else {
            let mut env = origin_env("bisect", origin_ref);
            env.extend(job_branch.env());
            let job = (folder, candidate.as_deref().unwrap_or_default());
            let code =
                run_test_phase(app, id, &dir, job, args, browser, &env, settings, stop, false).await;
            if stop.load(Ordering::SeqCst) {
                return None;
            }
            if code == Some(0) {
                "good"
            } else {
                "bad"
            }
        };
        match git_capture(git, worktree, &["bisect", verdict]) {
            Ok(text) => output = text,
            Err(e) => {
                emit_line(app, id, "error", e);
                return None;
            }
        }
        let reported = if verdict == "skip" {
            "skipped"
        } else {
            verdict
        };
        emit(
            app,
            RunEventPayload::bisect(
                id,
                BisectEvent {
                    event: "verdict",
                    step: Some(step),
                    steps_estimate: None,
                    sha: candidate,
                    verdict: Some(reported.to_string()),
                    first_bad: None,
                },
            ),
        );
    }
}

/// This app's server address and token: for the shell's own reads of its
/// server, and for the runs it starts ([`flake_lab_env`]).
fn server_info(app: &AppHandle) -> ServerInfo {
    let server = app.state::<ServerInfo>();
    ServerInfo {
        port: server.port,
        token: server.token.clone(),
    }
}

/// The reporter's `piwi` entry for a lab run in `worktree`: the linked
/// folder's, the newest the user has installed, else the worktree's own. The
/// test, its fixtures and Playwright always come from the worktree.
fn resolve_reporter_cli(folder: &Path, worktree: &Path) -> Option<PathBuf> {
    crate::runner::resolve_node_module(folder, &[REPORTER_CLI])
        .or_else(|| crate::runner::resolve_node_module(worktree, &[REPORTER_CLI]))
}

/// One flake-aware bisect step: `piwi flake verify <id> --bisect` in `dir`,
/// the linked folder's place in the worktree. Returns its exit code.
async fn run_flake_step(
    app: &AppHandle,
    id: u32,
    folder: &Path,
    dir: &Path,
    commit: &str,
    test_case_id: u64,
    job_branch: &JobBranch,
    variables: &[(String, String)],
    stop: &AtomicBool,
) -> Option<i32> {
    if stop.load(Ordering::SeqCst) {
        return None;
    }
    let Some(cli) = resolve_reporter_cli(folder, dir) else {
        emit_line(app, id, "error", "@piwitests/reporter is not installed in the linked folder or at this commit — install it to run the lab.");
        return None;
    };
    let args = flake_bisect_args(&cli, test_case_id);
    let mut env = lab_env_with_hub(app, id, false, folder, commit).await;
    env.extend(job_branch.env());
    run_sidecar_streaming(app, id, Some(&cli), dir, args, &env, variables).await
}

/// Run a Flake Lab session on one test at the commit of its latest failure, in
/// a throwaway worktree of the project's linked folder: checkout · install ·
/// `piwi flake`. The webview names the test and the options only; the project
/// and the commit come from the bundled server, and the arguments and the
/// environment are built here. Returns a run id; output streams as
/// `piwi:local-run` events, and the exit code is `piwi flake`'s (0 reproduced,
/// 1 not reproduced, 2 could not run). The lab runs for `environment` when the
/// window names one, never a protected one.
#[tauri::command]
pub async fn desktop_flake_lab_here(
    app: AppHandle,
    test_case_id: u64,
    suspect: Option<u32>,
    all: Option<bool>,
    runs: Option<u32>,
    budget_minutes: Option<u32>,
    environment: Option<EnvironmentPick>,
) -> Result<u32, String> {
    let options = FlakeLabOptions {
        suspect,
        all: all.unwrap_or(false),
        runs,
        budget_minutes,
    };
    options.validate()?;
    if test_case_id == 0 {
        return Err("invalid test case".into());
    }
    let plan_server = server_info(&app);
    let plan = tauri::async_runtime::spawn_blocking(move || {
        local_get_json(
            &plan_server,
            &format!("/api/test-cases/{test_case_id}/flake-plan?kind=reproduce&record=false"),
        )
    })
    .await
    .map_err(|e| e.to_string())??;
    let (project_id, commit) = parse_flake_target(&plan)?;
    let job_branch = JobBranch::of_plan(&plan);
    let commit = commit.ok_or(
        "the test's latest failure has no commit on record, so there is nothing to check out — run `piwi flake` in your checkout instead",
    )?;
    if !valid_sha(&commit) {
        return Err("the latest failure's commit is not a commit id".into());
    }
    let (folder, git, place) = resolve_repo(&app, &project_id)?;
    let settings = crate::environments::read_run_settings(&app, &project_id, environment).await?;
    settings.refuse_protected("Flake Lab", "its runs cannot be kept to the required tags")?;
    let dirty = git_capture(&git, &folder, &["status", "--porcelain"])
        .map(|out| is_dirty(&out))
        .unwrap_or(false);

    let state = app.state::<LocalRuns>();
    let id = state.allocate_id();
    let stop = Arc::new(AtomicBool::new(false));
    let cleaned = Arc::new(AtomicBool::new(false));
    let worktree = add_worktree_in(
        &worktrees_root(&app)?,
        &git,
        &place.root,
        &project_id,
        "flake-",
        &commit,
        id,
    )?;
    state.label(id, crate::runner::run_label("the Flake Lab session", &folder));
    state.register_job(
        id,
        Job {
            stop: stop.clone(),
            child: Arc::new(Mutex::new(None)),
            cleanup: Cleanup {
                git: git.clone(),
                folder: place.root.clone(),
                worktree: worktree.clone(),
                bisect: false,
            },
            cleaned: cleaned.clone(),
        },
    );

    tauri::async_runtime::spawn(async move {
        let code = flake_lab_driver(
            &app,
            id,
            &folder,
            &place,
            &worktree,
            &commit,
            dirty,
            test_case_id,
            &options,
            &job_branch,
            &settings,
            &stop,
        )
        .await;
        // A session that could not start reads as an error, never as "not reproduced".
        finish_job(
            &app,
            id,
            &git,
            &place.root,
            &worktree,
            false,
            &cleaned,
            Some(code.unwrap_or(2)),
        );
    });
    Ok(id)
}

#[allow(clippy::too_many_arguments)]
async fn flake_lab_driver(
    app: &AppHandle,
    id: u32,
    folder: &Path,
    place: &RepoPlace,
    worktree: &Path,
    commit: &str,
    dirty: bool,
    test_case_id: u64,
    options: &FlakeLabOptions,
    job_branch: &JobBranch,
    settings: &RunSettings,
    stop: &AtomicBool,
) -> Option<i32> {
    let (cli, dir) = prepare_lab(app, id, folder, place, worktree, commit, dirty, stop)?;
    if !place_env_file(app, id, folder, &dir, settings, None) {
        return None;
    }
    let args = flake_lab_args(&cli, test_case_id, options);
    let mut env = lab_env_with_hub(app, id, false, folder, commit).await;
    env.extend(job_branch.env());
    run_sidecar_streaming(app, id, Some(&cli), &dir, args, &env, &settings.envs()).await
}

/// The phases before a lab runs in its worktree: checkout, install, and the
/// reporter's `piwi` entry to run, with the linked folder's place in the
/// worktree, where it runs. None when a phase failed or the run was stopped.
#[allow(clippy::too_many_arguments)]
fn prepare_lab(
    app: &AppHandle,
    id: u32,
    folder: &Path,
    place: &RepoPlace,
    worktree: &Path,
    commit: &str,
    dirty: bool,
    stop: &AtomicBool,
) -> Option<(PathBuf, PathBuf)> {
    emit(app, RunEventPayload::phase(id, "checkout"));
    emit_line(
        app,
        id,
        "stdout",
        format!(
            "Worktree of {} (the latest failure) ready — your checkout is untouched.",
            &commit[..commit.len().min(12)]
        ),
    );
    if dirty {
        emit_line(
            app,
            id,
            "stdout",
            "Your checkout has uncommitted changes; they stay as they are, and the lab does not see them.",
        );
    }
    let dir = run_folder(app, id, worktree, &place.sub)?;

    emit(app, RunEventPayload::phase(id, "install"));
    if stop.load(Ordering::SeqCst) || !install_worktree(app, id, &place.root, worktree, &place.sub, stop) {
        return None;
    }

    emit(app, RunEventPayload::phase(id, "lab"));
    if stop.load(Ordering::SeqCst) {
        return None;
    }
    let Some(cli) = resolve_reporter_cli(folder, &dir) else {
        emit_line(app, id, "error", "@piwitests/reporter is not installed in the linked folder or at this commit — install it to run the lab.");
        return None;
    };
    Some((cli, dir))
}

/// Run an editor's Flake Lab job the developer started in the window: the
/// shell reads the request's commit and plan from the bundled server, checks
/// the commit out in a throwaway worktree of the project's linked folder,
/// installs, writes the plan beside the worktree and runs
/// `piwi flake --plan <file> --json` there against this app. The webview names
/// the project and the request only. Output streams as `piwi:local-run`
/// events, then a `lab` event with the report (null when it printed none),
/// then the exit: `piwi flake`'s code (0 reproduced, 1 not reproduced, 2 could
/// not run). The lab runs for `environment` when the window names one, never a
/// protected one.
#[tauri::command]
pub async fn desktop_flake_lab_job(
    app: AppHandle,
    project_id: String,
    request_id: String,
    environment: Option<EnvironmentPick>,
) -> Result<u32, String> {
    if !crate::repro::valid_request_id(&request_id) {
        return Err("invalid repro request id".into());
    }
    let read = server_info(&app);
    let path = format!("/api/desktop/repro-requests/{request_id}");
    let request = tauri::async_runtime::spawn_blocking(move || local_get_json(&read, &path))
        .await
        .map_err(|e| e.to_string())??;
    let (commit, plan) = parse_lab_job(&request)?;
    let job_branch = JobBranch::of_plan(&plan);
    let (folder, git, place) = resolve_repo(&app, &project_id)?;
    let settings = crate::environments::read_run_settings(&app, &project_id, environment).await?;
    settings.refuse_protected("Flake Lab", "its runs cannot be kept to the required tags")?;
    let dirty = git_capture(&git, &folder, &["status", "--porcelain"])
        .map(|out| is_dirty(&out))
        .unwrap_or(false);

    let state = app.state::<LocalRuns>();
    let id = state.allocate_id();
    let root = worktrees_root(&app)?;
    let worktree = add_worktree_in(&root, &git, &place.root, &project_id, "lab-job-", &commit, id)?;
    let cleanup = Cleanup {
        git: git.clone(),
        folder: place.root.clone(),
        worktree: worktree.clone(),
        bisect: false,
    };
    let plan_file = lab_plan_path(&root, &project_id, &request_id);
    let written = serde_json::to_vec_pretty(&plan)
        .map_err(|e| e.to_string())
        .and_then(|bytes| std::fs::write(&plan_file, bytes).map_err(|e| e.to_string()));
    if let Err(e) = written {
        perform_cleanup(&cleanup, &AtomicBool::new(false));
        return Err(e);
    }

    let stop = Arc::new(AtomicBool::new(false));
    let cleaned = Arc::new(AtomicBool::new(false));
    state.label(id, crate::runner::run_label("the Flake Lab job", &folder));
    state.register_job(
        id,
        Job {
            stop: stop.clone(),
            child: Arc::new(Mutex::new(None)),
            cleanup,
            cleaned: cleaned.clone(),
        },
    );

    tauri::async_runtime::spawn(async move {
        let code = lab_job_driver(
            &app, id, &folder, &place, &worktree, &commit, dirty, &plan_file, &job_branch, &settings,
            &stop,
        )
        .await;
        let _ = std::fs::remove_file(&plan_file);
        // A job that could not start reads as an error, never as "not reproduced".
        finish_job(
            &app,
            id,
            &git,
            &place.root,
            &worktree,
            false,
            &cleaned,
            Some(code.unwrap_or(2)),
        );
    });
    Ok(id)
}

#[allow(clippy::too_many_arguments)]
async fn lab_job_driver(
    app: &AppHandle,
    id: u32,
    folder: &Path,
    place: &RepoPlace,
    worktree: &Path,
    commit: &str,
    dirty: bool,
    plan_file: &Path,
    job_branch: &JobBranch,
    settings: &RunSettings,
    stop: &AtomicBool,
) -> Option<i32> {
    let (cli, dir) = prepare_lab(app, id, folder, place, worktree, commit, dirty, stop)?;
    if !place_env_file(app, id, folder, &dir, settings, None) {
        return None;
    }
    let args = lab_job_args(&cli, plan_file);
    let mut env = lab_env_with_hub(app, id, false, folder, commit).await;
    env.extend(job_branch.env());
    let (code, stdout) = run_sidecar(app, id, &dir, args, &env, &settings.envs(), true).await;
    crate::runner::emit_verdict(app, RunEventPayload::lab(id, parse_lab_report(&stdout)));
    code
}

/// The browser phase for a bisect step in `dir`, the linked folder's place in
/// the worktree, without emitting the "browser" phase header on every step
/// (the tray already shows the candidate).
async fn ensure_browser_for_step(
    app: &AppHandle,
    id: u32,
    dir: &Path,
    browser: Option<&str>,
    stop: &AtomicBool,
) -> bool {
    if stop.load(Ordering::SeqCst) {
        return false;
    }
    let Some(cli) = resolve_playwright_cli(dir) else {
        return false;
    };
    ensure_browser(app, id, dir, &cli, browser).await
}

/// `git show -s` for a commit, as the identity the tray shows and the cluster
/// records.
fn describe_commit(git: &Path, worktree: &Path, sha: &str) -> FirstBad {
    let full = git_capture(git, worktree, &["rev-parse", sha])
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|_| sha.to_string());
    let subject = git_capture(git, worktree, &["show", "-s", "--format=%s", sha])
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let author = git_capture(git, worktree, &["show", "-s", "--format=%an", sha])
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let date = git_capture(
        git,
        worktree,
        &["show", "-s", "--format=%ad", "--date=short", sha],
    )
    .ok()
    .map(|s| s.trim().to_string())
    .filter(|s| !s.is_empty());
    FirstBad {
        sha: full,
        subject,
        author,
        date,
    }
}

/// Drop a finished job from tracking, tear its worktree of the repository at
/// `root` down and emit the exit.
#[allow(clippy::too_many_arguments)]
fn finish_job(
    app: &AppHandle,
    id: u32,
    git: &Path,
    root: &Path,
    worktree: &Path,
    bisect: bool,
    cleaned: &AtomicBool,
    code: Option<i32>,
) {
    perform_cleanup(
        &Cleanup {
            git: git.to_path_buf(),
            folder: root.to_path_buf(),
            worktree: worktree.to_path_buf(),
            bisect,
        },
        cleaned,
    );
    let stopped = app.try_state::<LocalRuns>().is_some_and(|runs| {
        let stopped = runs.note_exit(id, code.or(Some(1)));
        runs.drop_job(id);
        stopped
    });
    emit(app, RunEventPayload::exit(id, code.or(Some(1)), stopped));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn valid_sha_accepts_7_to_40_lowercase_hex() {
        assert!(valid_sha("abc1234"));
        assert!(valid_sha("0123456789abcdef0123456789abcdef01234567"));
        assert!(!valid_sha("abc123")); // 6 chars
        assert!(!valid_sha("ABC1234")); // uppercase
        assert!(!valid_sha("abc123g")); // non-hex
        assert!(!valid_sha("")); // empty
        assert!(!valid_sha("0123456789abcdef0123456789abcdef012345678")); // 41 chars
        assert!(!valid_sha("abc 123")); // space
    }

    #[test]
    fn detects_the_package_manager_from_the_lockfile() {
        let dir = std::env::temp_dir().join(format!("piwi-pm-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(detect_package_manager(&dir), PackageManager::Npm);
        std::fs::write(dir.join("yarn.lock"), "").unwrap();
        assert_eq!(detect_package_manager(&dir), PackageManager::Yarn);
        std::fs::write(dir.join("pnpm-lock.yaml"), "").unwrap();
        // pnpm wins when both are present (checked first).
        assert_eq!(detect_package_manager(&dir), PackageManager::Pnpm);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn install_commands_are_frozen() {
        assert_eq!(PackageManager::Npm.install_command(), ("npm", &["ci"][..]));
        assert_eq!(
            PackageManager::Pnpm.install_command(),
            ("pnpm", &["install", "--frozen-lockfile"][..])
        );
        assert_eq!(
            PackageManager::Yarn.install_command(),
            ("yarn", &["install", "--frozen-lockfile"][..])
        );
    }

    #[test]
    fn files_equal_compares_bytes_and_requires_both() {
        let dir = std::env::temp_dir().join(format!("piwi-lock-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let a = dir.join("a");
        let b = dir.join("b");
        std::fs::write(&a, "same").unwrap();
        std::fs::write(&b, "same").unwrap();
        assert!(files_equal(&a, &b));
        std::fs::write(&b, "different").unwrap();
        assert!(!files_equal(&a, &b));
        assert!(!files_equal(&a, &dir.join("missing")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_a_bisect_step() {
        let output = "Bisecting: 3 revisions left to test after this (roughly 2 steps)\n[a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0] fix the guard\n";
        let progress = parse_bisect_progress(output).expect("progress");
        assert_eq!(progress.revisions_left, 3);
        assert_eq!(progress.steps_remaining, 2);
        assert_eq!(
            progress.sha.as_deref(),
            Some("a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0")
        );
    }

    #[test]
    fn parses_a_bisect_step_without_a_step_estimate() {
        let output = "Bisecting: 0 revisions left to test after this\n[abcdef1234567] last one\n";
        let progress = parse_bisect_progress(output).expect("progress");
        assert_eq!(progress.revisions_left, 0);
        assert_eq!(progress.steps_remaining, 0);
        assert_eq!(progress.sha.as_deref(), Some("abcdef1234567"));
    }

    #[test]
    fn a_line_that_is_not_a_bisect_step_yields_nothing() {
        assert_eq!(parse_bisect_progress("nothing to see here"), None);
    }

    #[test]
    fn parses_the_first_bad_commit() {
        let output =
            "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0 is the first bad commit\ncommit a1b2c3d4\nAuthor: Dev\n";
        assert_eq!(
            parse_first_bad(output).as_deref(),
            Some("a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0")
        );
        assert_eq!(parse_first_bad("still bisecting"), None);
    }

    fn cli() -> PathBuf {
        PathBuf::from("/repo/node_modules/@piwitests/reporter/dist/cli/index.js")
    }

    fn strings(args: &[String]) -> Vec<&str> {
        args.iter().map(String::as_str).collect()
    }

    #[test]
    fn a_lab_session_runs_piwi_flake_on_the_test_from_the_desktop_app() {
        let args = flake_lab_args(&cli(), 1842, &FlakeLabOptions::default());
        assert_eq!(
            strings(&args[1..]),
            ["flake", "1842", "--source", "desktop"]
        );
        assert_eq!(args[0], node_path(&cli()));
    }

    #[test]
    fn a_lab_session_passes_only_the_bounded_options() {
        let one = FlakeLabOptions {
            suspect: Some(2),
            all: false,
            runs: Some(6),
            budget_minutes: Some(20),
        };
        assert_eq!(
            strings(&flake_lab_args(&cli(), 7, &one)[1..]),
            [
                "flake",
                "7",
                "--suspect",
                "2",
                "--runs",
                "6",
                "--budget",
                "20m",
                "--source",
                "desktop"
            ]
        );
        let all = FlakeLabOptions {
            all: true,
            ..FlakeLabOptions::default()
        };
        assert_eq!(
            strings(&flake_lab_args(&cli(), 7, &all)[1..]),
            ["flake", "7", "--all", "--source", "desktop"]
        );
    }

    #[test]
    fn lab_options_out_of_bounds_are_refused() {
        assert!(FlakeLabOptions::default().validate().is_ok());
        let both = FlakeLabOptions {
            suspect: Some(1),
            all: true,
            ..FlakeLabOptions::default()
        };
        assert!(both.validate().is_err());
        for bad in [
            FlakeLabOptions {
                suspect: Some(0),
                ..FlakeLabOptions::default()
            },
            FlakeLabOptions {
                suspect: Some(51),
                ..FlakeLabOptions::default()
            },
            FlakeLabOptions {
                runs: Some(0),
                ..FlakeLabOptions::default()
            },
            FlakeLabOptions {
                runs: Some(101),
                ..FlakeLabOptions::default()
            },
            FlakeLabOptions {
                budget_minutes: Some(241),
                ..FlakeLabOptions::default()
            },
        ] {
            assert!(bad.validate().is_err(), "{bad:?}");
        }
    }

    #[test]
    fn a_flake_bisect_step_asks_verify_for_one_step_and_saves_nothing() {
        assert_eq!(
            strings(&flake_bisect_args(&cli(), 1842)[1..]),
            ["flake", "verify", "1842", "--bisect", "--source", "desktop"]
        );
    }

    #[test]
    fn a_lab_run_reaches_this_app_and_prefers_its_discovery_file() {
        let server = ServerInfo {
            port: 43210,
            token: "pd_secret".into(),
        };
        let env = flake_lab_env(&server, Some(Path::new("/home/dev/.piwi/desktop.json")));
        let get = |key: &str| env.iter().find(|(k, _)| *k == key).map(|(_, v)| v.as_str());
        assert_eq!(get("PIWI_DASHBOARD_URL"), Some("http://127.0.0.1:43210"));
        assert_eq!(get("PIWI_API_KEY"), Some("pd_secret"));
        assert_eq!(get("PIWI_DESKTOP_APP"), Some("prefer"));
        assert_eq!(get("PIWI_DESKTOP_KEY"), Some("1"));
        assert_eq!(
            get("PIWI_DESKTOP_CONFIG"),
            Some("/home/dev/.piwi/desktop.json")
        );
        assert_eq!(get("FORCE_COLOR"), Some("1"));
        assert_eq!(get("NO_COLOR"), Some(""));
        // Nothing else: the webview cannot add a variable.
        assert_eq!(env.len(), 7);
        // With no discovery file written, the reporter looks for one at its default path.
        let without = flake_lab_env(&server, None);
        let config = without.iter().find(|(k, _)| *k == "PIWI_DESKTOP_CONFIG");
        assert_eq!(config.map(|(_, v)| v.as_str()), Some(""));
    }

    #[test]
    fn a_reproduction_or_bisect_test_names_its_origin_and_cluster() {
        assert_eq!(
            origin_env("reproduce", Some("42")),
            [
                ("PIWI_ORIGIN", "reproduce".to_string()),
                ("PIWI_ORIGIN_REF", "42".to_string())
            ]
        );
        assert_eq!(
            origin_env("bisect", None),
            [("PIWI_ORIGIN", "bisect".to_string())]
        );
    }

    #[test]
    fn a_jobs_runs_record_the_reproduced_runs_branch_and_its_base() {
        let both = JobBranch::checked(Some("feat/x".into()), Some("main".into()));
        assert_eq!(
            both.env(),
            [
                ("PIWI_BRANCH", "feat/x".to_string()),
                ("PIWI_BASE_BRANCH", "main".to_string())
            ]
        );
        // A base branch alone names nothing; an empty name is none.
        let base_alone = JobBranch::checked(Some(String::new()), Some("main".into()));
        assert_eq!(base_alone.env(), []);
        assert_eq!(JobBranch::checked(None, None).env(), []);
        // A name git refuses is left out, and the job still runs.
        assert_eq!(
            JobBranch::checked(Some("--upload-pack=x".into()), None).env(),
            []
        );
        assert_eq!(
            JobBranch::checked(Some("release 2.0".into()), Some("main".into())).env(),
            []
        );
        assert_eq!(
            JobBranch::checked(Some("feat/x".into()), Some("a b".into())).env(),
            [("PIWI_BRANCH", "feat/x".to_string())]
        );
    }

    #[test]
    fn a_branch_name_follows_gits_rules() {
        for name in ["main", "feat/x", "release-1.2", "user/fix_42", "feat/café"] {
            assert!(valid_branch(name), "{name}");
        }
        for name in [
            "", "@", "HEAD", "-x", ".x", "a/.x", "/x", "x/", "x.", "x.lock", "a.lock/b", "a..b",
            "a//b", "a@{1}", "a b", "a~1", "a^", "a:b", "a?", "a*", "a[b", "a\\b", "a\nb",
        ] {
            assert!(!valid_branch(name), "{name:?}");
        }
        // As the dashboard's check, which git follows: only ASCII control characters are refused.
        assert!(valid_branch("feat\u{85}x"));
        assert!(!valid_branch(&"a".repeat(256)));
    }

    #[test]
    fn a_flake_lab_reads_the_failures_branch_from_its_plan() {
        let plan = serde_json::json!({ "projectId": 3, "failureBranch": "feat/x" });
        assert_eq!(
            JobBranch::of_plan(&plan).env(),
            [("PIWI_BRANCH", "feat/x".to_string())]
        );
        let older = serde_json::json!({ "projectId": 3 });
        assert_eq!(JobBranch::of_plan(&older).env(), []);
        let odd = serde_json::json!({ "failureBranch": "a b" });
        assert_eq!(JobBranch::of_plan(&odd).env(), []);
    }

    #[test]
    fn a_cluster_wins_over_the_chosen_reference_and_a_bad_reference_is_refused() {
        assert_eq!(
            origin_reference(Some(42), Some("job:ab12".into())),
            Ok(Some("42".to_string()))
        );
        assert_eq!(
            origin_reference(None, Some("job:ab12".into())),
            Ok(Some("job:ab12".to_string()))
        );
        assert_eq!(origin_reference(None, None), Ok(None));
        assert!(origin_reference(None, Some("a b".into())).is_err());
        assert!(origin_reference(None, Some(String::new())).is_err());
        assert!(origin_reference(None, Some("x".repeat(201))).is_err());
    }

    #[test]
    fn a_flake_step_exit_code_is_a_bisect_verdict() {
        assert_eq!(flake_step_verdict(Some(0)), Ok("good"));
        assert_eq!(flake_step_verdict(Some(1)), Ok("bad"));
        assert_eq!(flake_step_verdict(Some(125)), Ok("skip"));
        assert!(flake_step_verdict(Some(2)).is_err());
        assert!(flake_step_verdict(None).is_err());
    }

    #[test]
    fn a_lab_job_runs_piwi_flake_on_its_plan_file_and_prints_json() {
        let plan_file = PathBuf::from("/data/worktrees/3/lab-f00d.json");
        let args = lab_job_args(&cli(), &plan_file);
        assert_eq!(args[0], node_path(&cli()));
        assert_eq!(
            strings(&args[1..]),
            [
                "flake",
                "--plan",
                "/data/worktrees/3/lab-f00d.json",
                "--json"
            ]
        );
    }

    fn lab_request(kind: &str, status: &str, commit: &str) -> serde_json::Value {
        serde_json::json!({
            "id": "f00d",
            "kind": kind,
            "status": status,
            "job": { "commit": commit, "plan": { "version": 1, "kind": "reproduce" } },
        })
    }

    #[test]
    fn a_lab_job_is_read_from_a_started_flake_lab_request() {
        let (commit, plan) =
            parse_lab_job(&lab_request("flake-lab", "running", "ABCDEF1234567")).unwrap();
        assert_eq!(commit, "abcdef1234567");
        assert_eq!(
            plan,
            serde_json::json!({ "version": 1, "kind": "reproduce" })
        );

        assert!(parse_lab_job(&lab_request("bisect", "running", "abcdef1")).is_err());
        assert!(parse_lab_job(&lab_request("flake-lab", "waiting", "abcdef1")).is_err());
        assert!(parse_lab_job(&lab_request("flake-lab", "running", "HEAD~1")).is_err());
        assert!(parse_lab_job(&lab_request("flake-lab", "running", "--detach")).is_err());
        let no_plan = serde_json::json!({
            "kind": "flake-lab",
            "status": "running",
            "job": { "commit": "abcdef1", "plan": null },
        });
        assert!(parse_lab_job(&no_plan).is_err());
    }

    #[test]
    fn the_lab_report_is_the_json_object_its_output_ends_with() {
        let report = "{\n  \"kind\": \"reproduce\",\n  \"verdict\": \"reproduced\"\n}\n";
        assert_eq!(
            parse_lab_report(report),
            Some(serde_json::json!({ "kind": "reproduce", "verdict": "reproduced" }))
        );
        let after_a_warning = format!("(node:42) ExperimentalWarning: something\n{report}");
        assert_eq!(parse_lab_report(&after_a_warning), parse_lab_report(report));
        assert_eq!(parse_lab_report(""), None);
        assert_eq!(parse_lab_report("piwi flake: cannot read the plan\n"), None);
        assert_eq!(parse_lab_report("{ torn"), None);
        assert_eq!(parse_lab_report("[1, 2]"), None);
    }

    #[test]
    fn a_lab_jobs_plan_file_sits_beside_the_worktrees_never_in_one() {
        let root = PathBuf::from("/data/worktrees");
        let plan = lab_plan_path(&root, "3", "f00d");
        assert_eq!(plan, root.join("3").join("lab-f00d.json"));
        assert!(!plan.starts_with(root.join("3").join("lab-job-abcdef123456")));
    }

    #[test]
    fn reads_the_project_and_the_failure_commit_from_the_plan() {
        let plan = serde_json::json!({ "projectId": 3, "failureCommit": "ABCDEF1234567" });
        assert_eq!(
            parse_flake_target(&plan),
            Ok(("3".to_string(), Some("abcdef1234567".to_string())))
        );
        let no_commit = serde_json::json!({ "projectId": 3, "failureCommit": null });
        assert_eq!(parse_flake_target(&no_commit), Ok(("3".to_string(), None)));
        assert!(parse_flake_target(&serde_json::json!({})).is_err());
    }

    #[test]
    fn reads_a_dirty_checkout_from_git_status() {
        assert!(!is_dirty(""));
        assert!(!is_dirty("\n"));
        assert!(is_dirty(" M tests/a.spec.ts\n"));
        assert!(is_dirty("?? notes.txt\n"));
    }

    /// A git repository with one commit, removed when the test ends.
    struct Repo {
        dir: PathBuf,
        git: PathBuf,
    }

    impl Repo {
        fn new(label: &str) -> Option<Self> {
            let git = resolve_tool_in(
                &std::env::var_os("PATH")
                    .map(|p| std::env::split_paths(&p).collect::<Vec<_>>())
                    .unwrap_or_default(),
                &tool_candidates("git"),
            )?;
            let dir = std::env::temp_dir().join(format!("piwi-wt-{label}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(dir.join("repo")).unwrap();
            let repo = Self { dir, git };
            repo.run(&["init", "-q"]);
            std::fs::write(repo.folder().join("a.spec.ts"), "committed\n").unwrap();
            repo.run(&["add", "."]);
            repo.run(&[
                "-c",
                "user.email=t@t",
                "-c",
                "user.name=t",
                "commit",
                "-q",
                "-m",
                "one",
            ]);
            Some(repo)
        }
        fn folder(&self) -> PathBuf {
            self.dir.join("repo")
        }
        fn run(&self, args: &[&str]) -> String {
            let out = Command::new(&self.git)
                .arg("-C")
                .arg(self.folder())
                .args(args)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {args:?}: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8_lossy(&out.stdout).to_string()
        }
    }

    impl Drop for Repo {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn a_lab_worktree_leaves_a_dirty_checkout_as_it_is() {
        let Some(repo) = Repo::new("dirty") else {
            return; // no git on this machine
        };
        let head = repo.run(&["rev-parse", "HEAD"]).trim().to_string();
        std::fs::write(repo.folder().join("a.spec.ts"), "edited, not committed\n").unwrap();
        std::fs::write(repo.folder().join("notes.txt"), "untracked\n").unwrap();
        let status = repo.run(&["status", "--porcelain"]);
        assert!(is_dirty(&status));

        let root = repo.dir.join("worktrees");
        let worktree =
            add_worktree_in(&root, &repo.git, &repo.folder(), "3", "flake-", &head, 7).unwrap();

        assert_eq!(
            worktree,
            root.join("3").join(format!("flake-{}-7", &head[..12]))
        );
        assert_eq!(
            std::fs::read_to_string(worktree.join("a.spec.ts")).unwrap(),
            "committed\n"
        );
        assert!(!worktree.join("notes.txt").exists());
        // The checkout keeps its HEAD, its edit and its untracked file.
        assert_eq!(repo.run(&["rev-parse", "HEAD"]).trim(), head);
        assert_eq!(repo.run(&["status", "--porcelain"]), status);
        assert_eq!(
            std::fs::read_to_string(repo.folder().join("a.spec.ts")).unwrap(),
            "edited, not committed\n"
        );

        perform_cleanup(
            &Cleanup {
                git: repo.git.clone(),
                folder: repo.folder(),
                worktree: worktree.clone(),
                bisect: false,
            },
            &AtomicBool::new(false),
        );
        assert!(!worktree.exists());
        assert_eq!(repo.run(&["status", "--porcelain"]), status);
    }

    #[test]
    fn a_folder_inside_a_repository_is_found_at_its_place_in_a_worktree_of_the_root() {
        let Some(repo) = Repo::new("subfolder") else {
            return;
        };
        let e2e = repo.folder().join("e2e").join("web");
        std::fs::create_dir_all(&e2e).unwrap();
        std::fs::write(e2e.join("playwright.config.ts"), "export default {};\n").unwrap();
        repo.run(&["add", "."]);
        repo.run(&["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "e2e"]);
        let head = repo.run(&["rev-parse", "HEAD"]).trim().to_string();

        let at_root = repo_place(&repo.git, &repo.folder(), None).unwrap();
        assert_eq!(at_root.sub, PathBuf::new());
        let place = repo_place(&repo.git, &e2e, None).unwrap();
        assert_eq!(place.sub, Path::new("e2e").join("web"));
        assert_eq!(
            crate::runner::real_path(&place.root),
            crate::runner::real_path(&repo.folder())
        );
        assert_eq!(
            crate::runner::real_path(&at_root.root),
            crate::runner::real_path(&place.root)
        );

        let worktree =
            add_worktree_in(&repo.dir.join("worktrees"), &repo.git, &place.root, "3", "", &head, 1).unwrap();
        assert!(worktree.join(&place.sub).join("playwright.config.ts").is_file());
        perform_cleanup(
            &Cleanup {
                git: repo.git.clone(),
                folder: place.root.clone(),
                worktree: worktree.clone(),
                bisect: false,
            },
            &AtomicBool::new(false),
        );
        assert!(!worktree.exists());
    }

    #[test]
    fn a_commit_holds_the_linked_folder_only_when_it_tracks_it() {
        let Some(repo) = Repo::new("holds") else {
            return;
        };
        let before = repo.run(&["rev-parse", "HEAD"]).trim().to_string();
        let sub = Path::new("e2e").join("web");
        std::fs::create_dir_all(repo.folder().join(&sub)).unwrap();
        std::fs::write(repo.folder().join(&sub).join("a.spec.ts"), "").unwrap();
        repo.run(&["add", "."]);
        repo.run(&["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "e2e"]);
        let after = repo.run(&["rev-parse", "HEAD"]).trim().to_string();

        let root = repo.dir.join("worktrees");
        let old = add_worktree_in(&root, &repo.git, &repo.folder(), "3", "", &before, 1).unwrap();
        std::fs::create_dir_all(old.join(&sub).join("node_modules")).unwrap();
        assert!(!holds_folder(&repo.git, &old, &sub), "untracked files do not make it the commit's");
        assert!(holds_folder(&repo.git, &old, Path::new("")));
        let new = add_worktree_in(&root, &repo.git, &repo.folder(), "3", "", &after, 2).unwrap();
        assert!(holds_folder(&repo.git, &new, &sub));
        for worktree in [old, new] {
            perform_cleanup(
                &Cleanup {
                    git: repo.git.clone(),
                    folder: repo.folder(),
                    worktree,
                    bisect: false,
                },
                &AtomicBool::new(false),
            );
        }
    }

    #[test]
    fn a_folder_in_no_repository_is_refused() {
        let Some(repo) = Repo::new("no-repo") else {
            return;
        };
        let outside = repo.dir.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        let err = repo_place(&repo.git, &outside, None).err().unwrap();
        assert!(err.contains("no git repository"), "{err}");
    }

    #[test]
    fn a_home_tracked_for_its_dotfiles_is_no_projects_repository() {
        let Some(repo) = Repo::new("home") else {
            return;
        };
        let home = repo.dir.join("home");
        let shop = home.join("projects").join("shop");
        let app = home.join("projects").join("app");
        std::fs::create_dir_all(&shop).unwrap();
        std::fs::create_dir_all(&app).unwrap();
        for dir in [&home, &app] {
            let out = Command::new(&repo.git).arg("-C").arg(dir).args(["init", "-q"]).output().unwrap();
            assert!(out.status.success());
        }
        let err = repo_place(&repo.git, &shop, Some(&home)).err().unwrap();
        assert!(err.contains("no git repository"), "{err}");
        assert!(repo_place(&repo.git, &shop, None).is_ok(), "the home's repository, without the rule");
        let place = repo_place(&repo.git, &app, Some(&home)).unwrap();
        assert_eq!(crate::runner::real_path(&place.root), crate::runner::real_path(&app));
    }

    #[test]
    fn a_repository_git_cannot_read_is_said_in_gits_words() {
        let Some(repo) = Repo::new("unreadable") else {
            return;
        };
        repo.run(&["config", "core.repositoryformatversion", "99"]);
        let err = repo_place(&repo.git, &repo.folder(), None).err().unwrap();
        assert!(!err.contains("no git repository"), "{err}");
        assert!(err.contains("99"), "{err}");
    }

    #[test]
    fn every_link_a_job_borrowed_along_the_linked_folder_is_found_and_no_other() {
        let dir = std::env::temp_dir().join(format!("piwi-borrowed-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (root, worktree) = (dir.join("checkout"), dir.join("worktree"));
        let sub = Path::new("e2e").join("web");
        for rel in [Path::new(""), Path::new("e2e"), Path::new("other")] {
            std::fs::create_dir_all(root.join(rel).join("node_modules").join("pkg")).unwrap();
            std::fs::create_dir_all(worktree.join(rel)).unwrap();
            link_node_modules(&root.join(rel), &worktree.join(rel)).unwrap();
        }
        // A link that points elsewhere is no borrowed one.
        std::fs::create_dir_all(worktree.join(&sub)).unwrap();
        link_node_modules(&root.join("other"), &worktree.join(&sub)).unwrap();

        let links = borrowed_links(&root, &worktree, &sub);
        assert_eq!(links, [worktree.join("e2e").join("node_modules"), worktree.join("node_modules")]);
        for link in &links {
            remove_link(link).unwrap();
        }
        assert!(borrowed_links(&root, &worktree, &sub).is_empty());
        assert!(root.join("e2e").join("node_modules").join("pkg").is_dir());
        assert!(root.join("node_modules").join("pkg").is_dir());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn dependencies_install_where_the_nearest_lockfile_is() {
        let dir = std::env::temp_dir().join(format!("piwi-install-folder-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let sub = Path::new("apps").join("web");
        std::fs::create_dir_all(dir.join(&sub)).unwrap();
        assert_eq!(install_folder(&dir, &sub), sub, "no lockfile: the linked folder");
        std::fs::write(dir.join("pnpm-lock.yaml"), "").unwrap();
        assert_eq!(install_folder(&dir, &sub), PathBuf::new(), "the workspace root's");
        std::fs::write(dir.join("apps").join("yarn.lock"), "").unwrap();
        assert_eq!(install_folder(&dir, &sub), PathBuf::from("apps"), "the nearest one");
        std::fs::write(dir.join(&sub).join("package-lock.json"), "").unwrap();
        assert_eq!(install_folder(&dir, &sub), sub, "the linked folder's own");
        assert_eq!(install_folder(&dir, Path::new("")), PathBuf::new());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_commit_the_checkout_does_not_have_asks_for_a_fetch() {
        let Some(repo) = Repo::new("missing") else {
            return;
        };
        let err = add_worktree_in(
            &repo.dir.join("worktrees"),
            &repo.git,
            &repo.folder(),
            "3",
            "flake-",
            "0123456789abcdef0123456789abcdef01234567",
            1,
        )
        .unwrap_err();
        assert!(err.contains("git fetch"), "{err}");
    }

    #[test]
    fn jobs_at_the_same_commit_each_get_their_own_worktree() {
        let Some(repo) = Repo::new("same-commit") else {
            return;
        };
        let head = repo.run(&["rev-parse", "HEAD"]).trim().to_string();
        let root = repo.dir.join("worktrees");
        let first = add_worktree_in(&root, &repo.git, &repo.folder(), "3", "", &head, 1).unwrap();
        let second = add_worktree_in(&root, &repo.git, &repo.folder(), "3", "", &head, 2).unwrap();
        assert_ne!(first, second);
        assert!(first.join("a.spec.ts").is_file());

        perform_cleanup(
            &Cleanup {
                git: repo.git.clone(),
                folder: repo.folder(),
                worktree: second.clone(),
                bisect: false,
            },
            &AtomicBool::new(false),
        );
        assert!(!second.exists());
        assert!(first.join("a.spec.ts").is_file());
    }

    #[test]
    fn leftover_worktrees_are_moved_aside_and_deleted() {
        let dir = std::env::temp_dir().join(format!("piwi-leftover-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("worktrees").join("3").join("abc-1")).unwrap();
        std::fs::create_dir_all(dir.join(format!("{DISCARDED_PREFIX}old"))).unwrap();
        std::fs::create_dir_all(dir.join(".data")).unwrap();

        discard_leftover_worktrees(&dir);
        assert!(!dir.join("worktrees").exists());
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        let left = || {
            std::fs::read_dir(&dir)
                .unwrap()
                .flatten()
                .map(|entry| entry.file_name().to_string_lossy().to_string())
                .collect::<Vec<_>>()
        };
        while left() != [".data"] && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert_eq!(left(), [".data"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_reporter_cli_comes_from_the_linked_folder_first() {
        let dir = std::env::temp_dir().join(format!("piwi-cli-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let folder = dir.join("folder");
        let worktree = dir.join("worktree");
        let install = |at: &Path| {
            let cli = at.join("node_modules").join(REPORTER_CLI);
            std::fs::create_dir_all(cli.parent().unwrap()).unwrap();
            std::fs::write(&cli, "").unwrap();
            cli
        };
        std::fs::create_dir_all(&folder).unwrap();
        let in_worktree = install(&worktree);
        assert_eq!(resolve_reporter_cli(&folder, &worktree), Some(in_worktree));
        let in_folder = install(&folder);
        assert_eq!(resolve_reporter_cli(&folder, &worktree), Some(in_folder));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolves_a_tool_in_the_first_dir_that_holds_it() {
        let dir = std::env::temp_dir().join(format!("piwi-tool-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let a = dir.join("a");
        let b = dir.join("b");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        std::fs::write(b.join("git"), "").unwrap();
        let candidates = vec!["git".to_string()];
        assert_eq!(
            resolve_tool_in(&[a.clone(), b.clone()], &candidates),
            Some(b.join("git"))
        );
        assert_eq!(resolve_tool_in(&[a], &candidates), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_run_path_puts_each_node_modules_bin_first_nearest_first() {
        let dir = std::env::temp_dir().join(format!("piwi-run-path-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let folder = dir.join("app");
        std::fs::create_dir_all(folder.join("node_modules/.bin")).unwrap();
        std::fs::create_dir_all(dir.join("node_modules/.bin")).unwrap();
        let tool = dir.join("tools");
        let path = run_path(
            &folder,
            &[tool.clone(), folder.join("node_modules").join(".bin")],
        )
        .unwrap();
        let dirs: Vec<PathBuf> = std::env::split_paths(&path).collect();
        // A `node_modules/.bin` above the temporary folder, on a machine that has one, comes between them.
        assert_eq!(
            dirs[..2],
            [
                folder.join("node_modules").join(".bin"),
                dir.join("node_modules").join(".bin"),
            ]
        );
        assert_eq!(dirs.last(), Some(&tool));
        assert_eq!(
            dirs.iter()
                .filter(|d| **d == folder.join("node_modules").join(".bin"))
                .count(),
            1
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_workspace_root_is_told_by_its_manifest_or_pnpm_file() {
        let dir = std::env::temp_dir().join(format!("piwi-workspaces-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert!(!declares_workspaces(&dir));
        std::fs::write(dir.join("package.json"), r#"{"name":"app"}"#).unwrap();
        assert!(!declares_workspaces(&dir));
        std::fs::write(dir.join("package.json"), r#"{"workspaces":["packages/*"]}"#).unwrap();
        assert!(declares_workspaces(&dir));
        std::fs::write(dir.join("package.json"), "not json").unwrap();
        assert!(!declares_workspaces(&dir));
        std::fs::write(dir.join("pnpm-workspace.yaml"), "packages: []").unwrap();
        assert!(declares_workspaces(&dir));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn removing_a_borrowed_link_keeps_what_it_points_to() {
        let dir = std::env::temp_dir().join(format!("piwi-link-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let folder = dir.join("folder");
        let worktree = dir.join("worktree");
        std::fs::create_dir_all(folder.join("node_modules/pkg")).unwrap();
        std::fs::create_dir_all(&worktree).unwrap();
        link_node_modules(&folder, &worktree).unwrap();
        let link = worktree.join("node_modules");
        assert!(is_link(&link));
        assert!(!is_link(&folder.join("node_modules")));
        assert!(link_node_modules(&folder, &worktree).is_ok());
        remove_link(&link).unwrap();
        assert!(!link.exists());
        assert!(folder.join("node_modules/pkg").is_dir());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

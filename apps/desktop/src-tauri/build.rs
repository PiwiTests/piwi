use tauri_build::{AppManifest, Attributes};

// Declare our custom (app) commands so Tauri autogenerates an `allow-<command>`
// permission for each. The dashboard is served from a real loopback server, so
// the webview runs at a *remote* origin (`http://127.0.0.1:<port>`) — and Tauri
// refuses to expose app commands to remote content unless a capability
// explicitly grants them (`runtime-capabilities/remote.json`, added at startup
// for the sidecar's exact origin). Without this, every `invoke(...)` from the
// window is rejected by the ACL.
//
// Command names here MUST stay in sync with `tauri::generate_handler!` in
// `src/lib.rs` and the `allow-*` grants in the capability files; the
// `desktop-acl-consistency` test enforces that.
fn main() {
    tauri_build::try_build(
        Attributes::new().app_manifest(AppManifest::new().commands(&[
            "desktop_get_service_settings",
            "desktop_get_language",
            "desktop_set_language",
            "desktop_set_run_in_background",
            "desktop_set_start_on_login",
            "desktop_set_server_port",
            "desktop_set_retention_days",
            "desktop_open_external",
            "desktop_open_in_ide",
            "desktop_open_window",
            "desktop_open_output_window",
            "desktop_open_worker_window",
            "desktop_open_runs_window",
            "desktop_close_output_window",
            "desktop_close_other_output_windows",
            "desktop_bring_to_front",
            "desktop_notify",
            "desktop_log",
            "desktop_save_download",
            "desktop_download",
            "desktop_pick_folder",
            "desktop_pick_import_files",
            "desktop_pick_files_to_open",
            "desktop_inspect_folder",
            "desktop_find_importable_runs",
            "desktop_check_project_folder",
            "desktop_suggest_project_folders",
            "desktop_get_project_link",
            "desktop_folder_projects",
            "desktop_set_project_link",
            "desktop_run_local_tests",
            "desktop_stop_local_tests",
            "desktop_local_runs",
            "desktop_team_environments",
            "desktop_environment_run_settings",
            "desktop_keep_run_target_key",
            "desktop_forget_run_target",
            "desktop_request_folders",
            "desktop_find_request_folders",
            "desktop_link_request_folder",
            "desktop_unlink_request_folder",
            "desktop_link_team_project",
            "desktop_run_requested_tests",
            "desktop_run_repro",
            "desktop_reproduce_here",
            "desktop_bisect_here",
            "desktop_flake_lab_here",
            "desktop_flake_lab_job",
            "desktop_check_local_specs",
            "desktop_check_local_env",
            "desktop_take_pending_open_files",
            "desktop_take_linked_page",
            "desktop_mcp_clients",
            "desktop_mcp_connect",
            "desktop_mcp_disconnect",
            "desktop_mcp_reveal",
            "desktop_skills_read",
            "desktop_skills_write",
            "desktop_check_update",
            "desktop_get_release_notes",
            "desktop_install_update",
            "desktop_restart_app",
            "desktop_get_update_settings",
            "desktop_set_update_notification",
            "desktop_set_notification_choices",
            "desktop_set_run_progress",
        ])),
    )
    .expect("failed to run tauri-build");
}

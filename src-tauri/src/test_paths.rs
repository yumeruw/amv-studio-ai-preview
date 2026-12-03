//! Development-only isolation of application-owned storage.
use std::path::PathBuf;
use tauri::Manager;

pub(crate) fn root() -> Option<PathBuf> {
    #[cfg(debug_assertions)]
    {
        std::env::var_os("AMV_TEST_ROOT").map(PathBuf::from)
    }
    #[cfg(not(debug_assertions))]
    {
        None
    }
}

pub(crate) fn dir(app: &tauri::AppHandle, kind: &str) -> Result<PathBuf, String> {
    if let Some(root) = root() {
        if !root.is_absolute() {
            return Err("AMV_TEST_ROOT must be an absolute path".into());
        }
        return Ok(root.join(kind));
    }
    let path = match kind {
        "config" => app.path().app_config_dir(),
        "data" => app.path().app_data_dir(),
        "local-data" => app.path().app_local_data_dir(),
        "cache" => app.path().app_cache_dir(),
        "projects" => {
            return app
                .path()
                .document_dir()
                .map(|p| p.join("AMV Studio AI").join("Projects"))
                .map_err(|e| e.to_string());
        }
        _ => return Err("Unknown storage category".into()),
    };
    path.map_err(|e| e.to_string())
}

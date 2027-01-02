//! Application storage directories.
use std::path::PathBuf;
use tauri::Manager;

// Minimal Linux sessions may not have an XDG user-dirs.dirs file.
// Resolve only the conventional local folder in that case, without
// creating anything while listing recent projects.
#[cfg(target_os = "linux")]
pub(crate) fn fallback_folder(home: PathBuf, name: &str) -> Result<PathBuf, String> {
    if !home.is_absolute() || !matches!(name, "Documents" | "Downloads") {
        return Err("Invalid user directory".into());
    }
    let path = home.join(name);
    match std::fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_dir() => Ok(path),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(path),
        _ => Err("Invalid user directory".into()),
    }
}

pub(crate) fn dir(app: &tauri::AppHandle, kind: &str) -> Result<PathBuf, String> {
    let path = match kind {
        "config" => app.path().app_config_dir(),
        "data" => app.path().app_data_dir(),
        "local-data" => app.path().app_local_data_dir(),
        "cache" => app.path().app_cache_dir(),
        "projects" => {
            let documents = app.path().document_dir().map_err(|e| e.to_string());
            #[cfg(target_os = "linux")]
            let documents = documents.or_else(|_| {
                fallback_folder(
                    app.path().home_dir().map_err(|e| e.to_string())?,
                    "Documents",
                )
            });
            return documents.map(|p| p.join("AMV Studio AI").join("Projects"));
        }
        _ => return Err("Unknown storage category".into()),
    };
    path.map_err(|e| e.to_string())
}

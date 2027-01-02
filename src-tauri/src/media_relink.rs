//! Match only requested names inside a directory chosen in the native dialog.
//! Candidates are short lived and never become preview permissions by scanning.
use crate::{
    MediaReference, ProjectSessions, canonical_local_media_path, create_media_reference,
    media_project_path, require_media_reference, resolve_media_path,
};
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::SystemTime,
};
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

const DENIED: &str = "mediaPreviewDenied";
const MAX_VISITS: usize = 50_000;
const MAX_MATCHES: usize = 4096;

#[derive(Debug)]
pub(crate) struct Candidates {
    id: String,
    files: HashMap<PathBuf, (u64, SystemTime)>,
}

#[derive(Serialize)]
pub(crate) struct Scan {
    id: String,
    paths: Vec<String>,
    incomplete: bool,
}

fn name_key(value: &str) -> String {
    if cfg!(windows) {
        value.to_lowercase()
    } else {
        value.to_owned()
    }
}

fn stamp(path: &Path) -> Option<(u64, SystemTime)> {
    let info = fs::symlink_metadata(path).ok()?;
    if !info.is_file() || canonical_local_media_path(path).ok()?.as_os_str() != path.as_os_str() {
        return None;
    }
    Some((info.len(), info.modified().ok()?))
}

fn find_candidates(
    root: &Path,
    names: &[String],
    recursive: bool,
) -> Result<(Scan, Candidates), String> {
    let root = canonical_local_media_path(root).map_err(|e| e.to_string())?;
    let wanted: HashSet<_> = names.iter().map(|name| name_key(name)).collect();
    let mut pending = vec![root.clone()];
    let mut files = HashMap::new();
    let mut incomplete = false;
    let mut visits = 0;
    'dirs: while let Some(dir) = pending.pop() {
        if !canonical_local_media_path(&dir).is_ok_and(|p| p == dir && p.starts_with(&root)) {
            incomplete = true;
            continue;
        }
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(e) if dir == root => return Err(e.to_string()),
            Err(_) => {
                incomplete = true;
                continue;
            }
        };
        for entry in entries {
            visits += 1;
            if visits > MAX_VISITS || files.len() == MAX_MATCHES {
                incomplete = true;
                break 'dirs;
            }
            let Ok(entry) = entry else {
                incomplete = true;
                continue;
            };
            let Ok(kind) = entry.file_type() else {
                incomplete = true;
                continue;
            };
            if kind.is_symlink() {
                continue;
            }
            if kind.is_dir() && recursive {
                pending.push(entry.path());
            } else if kind.is_file()
                && entry
                    .file_name()
                    .to_str()
                    .is_some_and(|n| wanted.contains(&name_key(n)))
            {
                let path = entry.path();
                if let Some(version) = stamp(&path).filter(|_| path.to_str().is_some()) {
                    files.insert(path, version);
                } else {
                    incomplete = true;
                }
            }
        }
    }
    let id = uuid::Uuid::new_v4().to_string();
    let mut paths: Vec<_> = files
        .keys()
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    paths.sort();
    Ok((
        Scan {
            id: id.clone(),
            paths,
            incomplete,
        },
        Candidates { id, files },
    ))
}

#[tauri::command]
pub(crate) async fn pick_relink_folder(
    window: tauri::WebviewWindow,
    session_id: String,
    names: Vec<String>,
    recursive: bool,
    locale: String,
) -> Result<Option<Scan>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let app = window.app_handle();
        media_project_path(app, &session_id)?;
        let title = match (locale.as_str(), recursive) {
            ("fr", true) => "Rechercher les médias dans ce dossier et ses sous-dossiers",
            ("fr", false) => "Rechercher les médias dans ce dossier",
            (_, true) => "Find media in this folder and its subfolders",
            _ => "Find media in this folder",
        };
        let Some(selected) = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title(title)
            .blocking_pick_folder()
        else {
            return Ok(None);
        };
        let root = selected.into_path().map_err(|e| e.to_string())?;
        let (scan, scope) = find_candidates(&root, &names, recursive)?;
        app.state::<ProjectSessions>()
            .sessions
            .lock()
            .map_err(|e| e.to_string())?
            .get_mut(&session_id)
            .ok_or(DENIED)?
            .relink_candidates = Some(Arc::new(scope));
        Ok(Some(scan))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) fn clear_relink_candidates(
    sessions: tauri::State<'_, ProjectSessions>,
    session_id: String,
    scan_id: String,
) -> Result<(), String> {
    if let Some(active) = sessions
        .sessions
        .lock()
        .map_err(|e| e.to_string())?
        .get_mut(&session_id)
        && active
            .relink_candidates
            .as_ref()
            .is_some_and(|s| s.id == scan_id)
    {
        active.relink_candidates = None;
    }
    Ok(())
}

impl Candidates {
    fn accepts(&self, id: &str, path: &Path) -> bool {
        self.id == id
            && self
                .files
                .get(path)
                .is_some_and(|version| stamp(path).as_ref() == Some(version))
    }
}

#[derive(Serialize)]
pub(crate) struct CheckedMedia {
    reference: MediaReference,
    version: String,
}

// Keep the full timestamp outside JS numeric conversions. This is a cheap
// change detector for the time the user spends reviewing the candidates.
fn version(path: &Path) -> Result<String, String> {
    let path = canonical_local_media_path(path).map_err(|_| "storagePlanChanged")?;
    let info = fs::metadata(&path).map_err(|_| "storagePlanChanged")?;
    if !info.is_file() {
        return Err("storagePlanChanged".into());
    }
    let modified = info.modified().map_err(|_| "storagePlanChanged")?;
    Ok(format!("{:?}:{}:{:?}", path, info.len(), modified))
}

#[tauri::command]
pub(crate) async fn verify_relink_media(
    app: tauri::AppHandle,
    session_id: String,
    scan_id: Option<String>,
    path: PathBuf,
) -> Result<CheckedMedia, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<ProjectSessions>();
        let value = path.to_str().ok_or(DENIED)?;
        let Some(scan_id) = scan_id else {
            // Files chosen individually already have an explicit session grant.
            if !path.is_absolute() {
                return Err(DENIED.into());
            }
            require_media_reference(&app, &session_id, value)?;
            let before = version(&path)?;
            let reference = create_media_reference(value.to_owned())?;
            if before != version(&path)? {
                return Err("storagePlanChanged".into());
            }
            require_media_reference(&app, &session_id, value)?;
            return Ok(CheckedMedia {
                reference,
                version: before,
            });
        };
        let scope = state
            .sessions
            .lock()
            .map_err(|e| e.to_string())?
            .get(&session_id)
            .and_then(|s| s.relink_candidates.clone())
            .ok_or(DENIED)?;
        if !scope.accepts(&scan_id, &path) {
            return Err("storagePlanChanged".into());
        }
        let reference = create_media_reference(value.to_owned())?;
        let version = version(&path)?;
        if !scope.accepts(&scan_id, &path) {
            return Err("storagePlanChanged".into());
        }
        let mut registry = state.sessions.lock().map_err(|e| e.to_string())?;
        let session = registry.get_mut(&session_id).ok_or(DENIED)?;
        if !session
            .relink_candidates
            .as_ref()
            .is_some_and(|s| Arc::ptr_eq(&scope, s))
        {
            return Err(DENIED.into());
        }
        session.media_paths.insert(path);
        Ok(CheckedMedia { reference, version })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn confirm_relink_media(
    app: tauri::AppHandle,
    session_id: String,
    files: Vec<(String, String)>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        for (path, expected) in files {
            require_media_reference(&app, &session_id, &path)?;
            if !Path::new(&path).is_absolute() || version(Path::new(&path))? != expected {
                return Err("storagePlanChanged".into());
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

// Refresh availability without spawning a decoder, asking for access or probing unapproved paths.
#[tauri::command]
pub(crate) async fn refresh_project_media(
    app: tauri::AppHandle,
    session_id: String,
    paths: Vec<String>,
) -> Result<Vec<bool>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<ProjectSessions>();
        let (project, approved) = {
            let registry = state.sessions.lock().map_err(|e| e.to_string())?;
            let s = registry.get(&session_id).ok_or(DENIED)?;
            (s.path.clone(), s.media_paths.clone())
        };
        let mut missing = vec![true; paths.len()];
        let length = paths.len();
        let size = if length < 32 {
            length.max(1)
        } else {
            length.div_ceil(4)
        };
        std::thread::scope(|scope| {
            let check = |paths: &[String], flags: &mut [bool]| {
                for (path, flag) in paths.iter().zip(flags) {
                    let path = resolve_media_path(path, &project);
                    *flag = !approved.contains(&path)
                        || !canonical_local_media_path(&path).is_ok_and(|p| p.is_file());
                }
            };
            let mut chunks = paths.chunks(size).zip(missing.chunks_mut(size));
            if let Some((paths, flags)) = chunks.next() {
                for (batch, part) in chunks {
                    scope.spawn(move || check(batch, part));
                }
                check(paths, flags);
            }
        });
        media_project_path(&app, &session_id)?;
        Ok(missing)
    })
    .await
    .map_err(|e| e.to_string())?
}

use crate::external_process::{media_command, media_program, python_command};
use std::collections::BTreeSet;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{Manager, ipc::Channel};

use crate::export_process::{PROBE_TIMEOUT, drain_bounded, run};
use crate::visual_analysis::{self, VisualMetrics};

const CANCELLED: &str = "Analyse des plans annulée.";
const MAX_CUTS: usize = 100_000;
pub(crate) const INPUT_OPTIONS: &[&str] = &[
    "-protocol_whitelist",
    "file",
    "-format_whitelist",
    "mov,matroska,webm,avi",
];

#[derive(Clone, Copy, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ShotEngine {
    #[default]
    FfmpegScdet,
    AmvTools,
    AmvToolsNvdec,
    AmvToolsHybrid,
    AmvToolsHybridNvdec,
}

impl ShotEngine {
    fn hybrid(self) -> bool {
        matches!(self, Self::AmvToolsHybrid | Self::AmvToolsHybridNvdec)
    }

    fn nvdec(self) -> bool {
        matches!(self, Self::AmvToolsNvdec | Self::AmvToolsHybridNvdec)
    }
}

#[derive(Serialize)]
pub(crate) struct ShotProgress {
    analyzed_us: i64,
    end_us: i64,
    visual: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    metadata: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    cpu_fallback: bool,
}

#[derive(Debug, Deserialize, Serialize)]
struct SceneRange {
    start_us: i64,
    end_us: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    visual_change: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    visual: Option<VisualMetrics>,
}

#[derive(Serialize)]
pub(crate) struct ShotAnalysis {
    schema_version: u32,
    engine: ShotEngine,
    source: String,
    cached: bool,
    visual_warning: Option<String>,
    semantic_count: usize,
    visual_ready: bool,
    scenes: Vec<AnalyzedScene>,
}

#[derive(Serialize)]
struct AnalyzedScene {
    #[serde(flatten)]
    range: SceneRange,
    #[serde(skip_serializing_if = "Option::is_none")]
    content: Option<crate::wd_tagger::Content>,
    #[serde(skip_serializing_if = "Option::is_none")]
    previous_similarity: Option<f32>,
}

const INDEX_REVISION: u32 = 2;
const MAX_LIBRARY_SOURCES: usize = 4096;
const MAX_LIBRARY_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq)]
struct SourceStamp {
    size: u64,
    modified: SystemTime,
}

impl SourceStamp {
    fn read(path: &Path) -> io::Result<Self> {
        let metadata = path.metadata()?;
        if !metadata.is_file() {
            return Err(io::Error::other("La source vidéo n’est plus un fichier."));
        }
        Ok(Self {
            size: metadata.len(),
            modified: metadata.modified()?,
        })
    }
}

#[derive(Clone, Deserialize, Serialize)]
struct IndexHeader {
    source: PathBuf,
    stamp: SourceStamp,
    revision: u32,
    threshold: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    content_threshold: Option<u8>,
    #[serde(default)]
    engine: ShotEngine,
    count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    visual_revision: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    identity: Option<(u64, u64)>,
}

#[derive(Serialize)]
pub(crate) struct IndexedSource {
    source: PathBuf,
    threshold: u8,
    engine: ShotEngine,
    count: usize,
    semantic_count: usize,
    wd_count: usize,
    visual_ready: bool,
    status: &'static str,
    authorized: bool,
    retired: bool,
}

fn library_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    crate::test_paths::dir(app, "local-data").map(|dir| dir.join("scene-library"))
}

fn index_path(dir: &Path, source: &Path) -> PathBuf {
    let hash = Sha256::digest(source.as_os_str().as_encoded_bytes());
    dir.join(format!("{hash:x}.amvindex"))
}

fn index_files(dir: &Path) -> io::Result<Vec<(PathBuf, u64)>> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let files: Vec<_> = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let path = entry.path();
            let name = path.file_stem()?.to_str()?;
            if path.extension()? != "amvindex"
                || name.len() != 64
                || !name.bytes().all(|byte| byte.is_ascii_hexdigit())
                || !entry.file_type().ok()?.is_file()
            {
                return None;
            }
            Some((path, entry.metadata().ok()?.len()))
        })
        .take(MAX_LIBRARY_SOURCES + 1)
        .collect();
    if files.len() > MAX_LIBRARY_SOURCES {
        return Err(io::Error::other(
            "La bibliothèque dépasse la limite de sources.",
        ));
    }
    Ok(files)
}

fn pending_cut_files(dir: &Path) -> impl Iterator<Item = PathBuf> {
    std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name();
            let id = name
                .to_str()?
                .strip_prefix(".scene-index-")?
                .strip_suffix(".tmp")?;
            uuid::Uuid::parse_str(id).ok()?;
            let path = entry.path();
            crate::owned_storage::file_size(&path)?;
            Some(path)
        })
}

fn recover_pending_cuts(dir: &Path) {
    for pending in pending_cut_files(dir) {
        let Ok(file) = std::fs::File::open(&pending) else {
            continue;
        };
        let mut reader = BufReader::new(file);
        let Some(header) = read_index_header(&mut reader) else {
            continue;
        };
        if std::fs::symlink_metadata(index_path(dir, &header.source)).is_ok()
            || header.revision != INDEX_REVISION
        {
            continue;
        }
        if !crate::canonical_local_media_path(&header.source)
            .and_then(|path| SourceStamp::read(&path))
            .is_ok_and(|stamp| stamp == header.stamp)
        {
            continue;
        }
        if let Some(scenes) = read_index_scenes(reader, &header) {
            let _ = write_index(dir, &header, &scenes);
        }
    }
}

fn read_index_header(reader: &mut impl BufRead) -> Option<IndexHeader> {
    let mut line = String::new();
    reader.take(64 * 1024).read_line(&mut line).ok()?;
    if !line.ends_with('\n') {
        return None;
    }
    let header: IndexHeader = serde_json::from_str(&line).ok()?;
    (header.source.is_absolute()
        && (1..=100).contains(&header.threshold)
        && header
            .content_threshold
            .is_none_or(|value| (1..=100).contains(&value))
        && (1..=MAX_CUTS + 1).contains(&header.count))
    .then_some(header)
}

fn read_index(
    path: &Path,
    source: &Path,
    stamp: SourceStamp,
    threshold: u8,
) -> Option<(IndexHeader, Vec<SceneRange>)> {
    let (header, scenes) = read_current_index(path, source, stamp)?;
    (header.threshold == threshold).then_some((header, scenes))
}

fn read_current_index(
    path: &Path,
    source: &Path,
    stamp: SourceStamp,
) -> Option<(IndexHeader, Vec<SceneRange>)> {
    let mut reader = BufReader::new(std::fs::File::open(path).ok()?);
    let header = read_index_header(&mut reader)?;
    if header.source != source || header.stamp != stamp || header.revision != INDEX_REVISION {
        return None;
    }
    let scenes = read_index_scenes(reader, &header)?;
    Some((header, scenes))
}

fn read_index_scenes(reader: impl Read, header: &IndexHeader) -> Option<Vec<SceneRange>> {
    let mut scenes = read_scenes_json(reader)?;
    if header.visual_revision != Some(visual_analysis::REVISION) {
        for scene in &mut scenes {
            scene.visual = None;
        }
    } else if header.engine.hybrid() {
        for metrics in scenes.iter_mut().filter_map(|scene| scene.visual.as_mut()) {
            metrics.discard_unverified_grayscale_palette();
        }
    }
    (scenes.len() == header.count).then_some(scenes)
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct SemanticScene {
    pub(crate) start_us: i64,
    pub(crate) end_us: i64,
    pub(crate) intensity: Option<f32>,
    pub(crate) motion: Option<crate::visual_analysis::Motion>,
}

impl SemanticScene {
    pub(crate) fn matches(
        &self,
        min_seconds: Option<f64>,
        min_intensity: Option<f32>,
        motion: Option<crate::visual_analysis::Motion>,
    ) -> bool {
        min_seconds.is_none_or(|min| (self.end_us - self.start_us) as f64 / 1e6 >= min)
            && min_intensity.is_none_or(|min| self.intensity.is_some_and(|value| value >= min))
            && motion.is_none_or(|motion| self.motion == Some(motion))
    }
}

pub(crate) struct SemanticLayout {
    pub(crate) source: PathBuf,
    pub(crate) signature: String,
    pub(crate) scenes: Vec<SemanticScene>,
    pub(crate) prefer_nvdec: bool,
}

fn semantic_layout(file: &Path, source: Option<&Path>) -> Option<SemanticLayout> {
    let mut reader = BufReader::new(std::fs::File::open(file).ok()?);
    let header = read_index_header(&mut reader)?;
    if source.is_some_and(|path| path != header.source)
        || index_path(file.parent()?, &header.source) != file
    {
        return None;
    }
    let local = crate::canonical_local_media_path(&header.source).ok()?;
    let stamp = SourceStamp::read(&local).ok()?;
    if header
        .identity
        .is_some_and(|identity| crate::media_server::file_identity(&local) != Some(identity))
    {
        return None;
    }
    let scenes = read_index_scenes(reader, &header)?;
    semantic_layout_from_scenes(&header, stamp, &scenes)
}

fn semantic_layout_from_scenes(
    header: &IndexHeader,
    stamp: SourceStamp,
    scenes: &[SceneRange],
) -> Option<SemanticLayout> {
    if header.stamp != stamp || header.revision != INDEX_REVISION {
        return None;
    }
    let mut layout = build_layout(
        header.source.clone(),
        stamp,
        header.content_threshold.unwrap_or(header.threshold),
        scenes,
    )?;
    layout.prefer_nvdec = header.engine.nvdec();
    Some(layout)
}

fn same_cut_ranges(left: &[SceneRange], right: &[SceneRange]) -> bool {
    left.len() == right.len()
        && left
            .iter()
            .zip(right)
            .all(|(a, b)| a.start_us == b.start_us && a.end_us == b.end_us)
}

fn build_layout(
    source: PathBuf,
    stamp: SourceStamp,
    threshold: u8,
    scenes: &[SceneRange],
) -> Option<SemanticLayout> {
    let mut hash = Sha256::new();
    hash.update(serde_json::to_vec(&(stamp, threshold)).ok()?);
    let scenes = scenes
        .iter()
        .map(|scene| {
            hash.update(scene.start_us.to_le_bytes());
            hash.update(scene.end_us.to_le_bytes());
            SemanticScene {
                start_us: scene.start_us,
                end_us: scene.end_us,
                intensity: scene.visual.as_ref().and_then(|visual| visual.intensity),
                motion: scene.visual.as_ref().and_then(|visual| visual.motion_type),
            }
        })
        .collect();
    Some(SemanticLayout {
        source,
        signature: format!("{:x}", hash.finalize()),
        scenes,
        prefer_nvdec: false,
    })
}

pub(crate) fn semantic_source(
    app: &tauri::AppHandle,
    source: &Path,
) -> Result<SemanticLayout, String> {
    let dir = library_dir(app)?;
    semantic_layout(&index_path(&dir, source), Some(source)).ok_or_else(|| {
        "Index de coupes indisponible. Indexe d’abord cette source dans le Dérushage.".into()
    })
}

pub(crate) fn semantic_sources(
    app: &tauri::AppHandle,
    session_id: String,
) -> Result<impl Iterator<Item = SemanticLayout>, String> {
    let dir = library_dir(app)?;
    let files = index_files(&dir).map_err(|e| e.to_string())?;
    let app = app.clone();
    Ok(files.into_iter().filter_map(move |(file, _)| {
        let header = read_index_header(&mut BufReader::new(std::fs::File::open(&file).ok()?))?;
        crate::require_media_reference(&app, &session_id, header.source.to_str()?).ok()?;
        semantic_layout(&file, Some(&header.source))
    }))
}

fn write_index(dir: &Path, header: &IndexHeader, scenes: &[SceneRange]) -> Result<(), String> {
    let path = index_path(dir, &header.source);
    let payload = serde_json::to_vec(scenes).map_err(|e| e.to_string())?;
    if payload.len() > MAX_CACHE_BYTES {
        return Err("Cette source dépasse la taille d’index autorisée.".into());
    }
    let mut bytes = serde_json::to_vec(header).map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    bytes.extend(payload);
    let files = index_files(dir).map_err(|e| e.to_string())?;
    if (files.len() == MAX_LIBRARY_SOURCES && !files.iter().any(|(file, _)| *file == path))
        || files
            .iter()
            .filter(|(file, _)| *file != path)
            .map(|(_, size)| *size)
            .fold(bytes.len() as u64, u64::saturating_add)
            > MAX_LIBRARY_BYTES
    {
        return Err("La bibliothèque a atteint sa limite de stockage.".into());
    }
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let temp = dir.join(format!(".scene-index-{}.tmp", uuid::Uuid::new_v4()));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|e| e.to_string())?;
    let written = file.write_all(&bytes).and_then(|_| file.sync_all());
    drop(file);
    let published = written.and_then(|_| crate::publish_thumbnail_temp_file(&temp, &path));
    if published.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    published.map_err(|e| format!("Impossible de publier l’index vidéo : {e}"))
}

#[tauri::command]
pub(crate) async fn list_indexed_sources(
    app: tauri::AppHandle,
    session_id: String,
    global: Option<bool>,
) -> Result<Vec<IndexedSource>, String> {
    let dir = library_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::media_project_path(&app, &session_id)?;
        let global = global.unwrap_or(false);
        if global {
            let mutation = app.state::<crate::semantic_search::LibraryMutation>();
            let _guard = mutation.0.lock().map_err(|e| e.to_string())?;
            recover_pending_cuts(&dir);
        }
        let retired = retired_sources(&dir)?;
        let root = crate::test_paths::dir(&app, "local-data")?;
        let tags = crate::wd_tagger::selected(&root);
        let tags_dir = root.join("semantic-index");
        let mut sources: Vec<_> = index_files(&dir)
            .map_err(|e| e.to_string())?
            .into_iter()
            .filter_map(|(file, _)| {
                let mut reader = BufReader::new(std::fs::File::open(&file).ok()?);
                let header = read_index_header(&mut reader)?;
                if index_path(&dir, &header.source) != file {
                    return None;
                }
                let authorized =
                    crate::require_media_reference(&app, &session_id, header.source.to_str()?)
                        .is_ok();
                if !global && !authorized {
                    return None;
                }
                let stamp = crate::canonical_local_media_path(&header.source)
                    .and_then(|path| SourceStamp::read(&path));
                let layout = stamp
                    .as_ref()
                    .ok()
                    .filter(|&&stamp| stamp == header.stamp && header.revision == INDEX_REVISION)
                    .and_then(|&stamp| {
                        read_index_scenes(reader, &header)
                            .and_then(|scenes| semantic_layout_from_scenes(&header, stamp, &scenes))
                    });
                let status = match stamp {
                    Ok(_) if layout.is_some() => "ready",
                    Ok(_) => "stale",
                    Err(_) => "missing",
                };
                Some(IndexedSource {
                    semantic_count: layout.as_ref().map_or(0, |layout| {
                        crate::semantic_search::embedding_count_for_layout(&tags_dir, layout)
                    }),
                    wd_count: tags
                        .zip(layout.as_ref())
                        .map(|(variant, layout)| {
                            crate::wd_tagger::count(&tags_dir, layout, variant)
                        })
                        .unwrap_or(0),
                    visual_ready: status == "ready"
                        && header.visual_revision == Some(visual_analysis::REVISION),
                    retired: retired.contains(&header.source),
                    authorized,
                    source: header.source,
                    threshold: header.threshold,
                    engine: header.engine,
                    count: header.count,
                    status,
                })
            })
            .collect();
        sources.sort_by(|a, b| a.source.cmp(&b.source));
        Ok(sources)
    })
    .await
    .map_err(|e| e.to_string())?
}

const RETIRED_FILE: &str = "retired-sources.json";

fn retired_sources(dir: &Path) -> Result<BTreeSet<PathBuf>, String> {
    let path = dir.join(RETIRED_FILE);
    match std::fs::symlink_metadata(&path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(BTreeSet::new()),
        Ok(metadata) if metadata.is_file() => {
            let bytes =
                crate::read_limited_file(&path, 8 * 1024 * 1024).map_err(|e| e.to_string())?;
            serde_json::from_slice(&bytes).map_err(|e| e.to_string())
        }
        _ => Err("Bibliothèque des sources retirées indisponible.".into()),
    }
}

fn write_retired_sources(dir: &Path, sources: &BTreeSet<PathBuf>) -> Result<(), String> {
    let bytes = serde_json::to_vec(sources).map_err(|e| e.to_string())?;
    if bytes.len() > 8 * 1024 * 1024 {
        return Err("La liste des sources retirées est pleine.".into());
    }
    crate::write_atomic_bytes(&dir.join(RETIRED_FILE), &bytes)
}

fn registered_header(dir: &Path, source: &Path) -> Option<IndexHeader> {
    let path = index_path(dir, source);
    crate::owned_storage::file_size(&path)?;
    let header = read_index_header(&mut BufReader::new(std::fs::File::open(path).ok()?))?;
    (header.source == source).then_some(header)
}

fn source_selection(sources: Vec<String>) -> Result<BTreeSet<PathBuf>, String> {
    if sources.is_empty() || sources.len() > MAX_LIBRARY_SOURCES {
        return Err("Sélection de sources invalide.".into());
    }
    Ok(sources.into_iter().map(PathBuf::from).collect())
}

fn approve_catalogue_sources(
    pending: Vec<PathBuf>,
    confirm: impl FnOnce(&[PathBuf]) -> Result<bool, String>,
    validate: impl Fn(&Path) -> Result<(), String>,
) -> Result<Option<Vec<PathBuf>>, String> {
    if !pending.is_empty() && !confirm(&pending)? {
        return Ok(None);
    }
    // Catalogue membership can be established from the local index alone.
    // Resolving or opening a media path may contact a network filesystem.
    for source in &pending {
        validate(source)?;
    }
    Ok(Some(pending))
}

#[tauri::command]
pub(crate) async fn set_derush_retired(
    app: tauri::AppHandle,
    sources: Vec<String>,
    retired: bool,
) -> Result<(), String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    let sources = source_selection(sources)?;
    let dir = library_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mutation = app.state::<crate::semantic_search::LibraryMutation>();
        let _guard = mutation.0.lock().map_err(|e| e.to_string())?;
        let mut saved = retired_sources(&dir)?;
        for source in sources {
            if retired {
                if registered_header(&dir, &source).is_some() {
                    saved.insert(source);
                }
            } else {
                saved.remove(&source);
            }
        }
        write_retired_sources(&dir, &saved)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn authorize_derush_sources(
    window: tauri::WebviewWindow,
    session_id: String,
    sources: Vec<String>,
    locale: String,
    project_session_id: Option<String>,
) -> Result<bool, String> {
    let sources = source_selection(sources)?;
    let app = window.app_handle().clone();
    let dir = library_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::media_project_path(&app, &session_id)?;
        let project_reference = |source: &Path| {
            project_session_id.as_ref().is_some_and(|id| {
                crate::media_project_path(&app, id).is_ok_and(|path| path.is_some())
                    && source
                        .to_str()
                        .is_some_and(|path| crate::require_media_reference(&app, id, path).is_ok())
            })
        };
        let mut pending = Vec::new();
        for source in sources {
            if source
                .to_str()
                .is_some_and(|path| crate::require_media_reference(&app, &session_id, path).is_ok())
            {
                continue;
            }
            if registered_header(&dir, &source).is_none() && !project_reference(&source) {
                return Err("mediaPreviewDenied".into());
            }
            pending.push(source);
        }
        let Some(pending) = approve_catalogue_sources(
            pending,
            |paths| crate::derush_consent::confirm(&window, locale == "fr", paths),
            |source| {
                let indexed = registered_header(&dir, source).is_some();
                if !indexed && !project_reference(source) {
                    return Err("mediaPreviewDenied".into());
                }
                let canonical = crate::canonical_video_preview_path(source)?;
                if indexed && canonical != source {
                    return Err("mediaPreviewDenied".into());
                }
                crate::check_original_media_path(&app, &canonical)
            },
        )?
        else {
            return Ok(false);
        };
        if pending.is_empty() {
            return Ok(true);
        }
        app.state::<crate::ProjectSessions>()
            .sessions
            .lock()
            .map_err(|error| error.to_string())?
            .get_mut(&session_id)
            .ok_or("mediaPreviewDenied")?
            .media_paths
            .extend(pending);
        Ok(true)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn model_index_paths(dir: &Path, source: &Path) -> Vec<PathBuf> {
    std::iter::once(crate::semantic_search::source_cache_path(dir, source))
        .chain(
            crate::wd_tagger::Variant::ALL
                .into_iter()
                .map(|variant| crate::wd_tagger::index_path(dir, source, variant)),
        )
        .collect()
}

fn reuse_moved_index(
    scene_dir: &Path,
    semantic_dir: &Path,
    source: &Path,
    replacement: &Path,
) -> Result<(), String> {
    let mut header = registered_header(scene_dir, source).ok_or("derushIndexMissing")?;
    let new_file = index_path(scene_dir, replacement);
    if std::fs::symlink_metadata(&new_file).is_ok() {
        return Err("derushDestinationIndexed".into());
    }
    let stamp = SourceStamp::read(replacement).map_err(|e| e.to_string())?;
    let identity = crate::media_server::file_identity(replacement);
    if identity.is_none() || stamp != header.stamp || identity != header.identity {
        return Err("derushIdentityMismatch".into());
    }
    let (_, scenes) = read_index(
        &index_path(scene_dir, source),
        source,
        stamp,
        header.threshold,
    )
    .ok_or("derushIndexMissing")?;
    let mut retired = retired_sources(scene_dir)?;
    // Both names point at a cache that is always replaced atomically. Keep the
    // original files so a move back to the original location can still reuse them.
    for (old, new) in model_index_paths(semantic_dir, source)
        .into_iter()
        .zip(model_index_paths(semantic_dir, replacement))
    {
        if crate::owned_storage::directory_is_owned(semantic_dir)
            && crate::owned_storage::file_size(&old).is_some()
        {
            match std::fs::hard_link(&old, &new) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                    if crate::owned_storage::file_size(&new).is_none() {
                        return Err("derushDestinationIndexed".into());
                    }
                    let old_id = std::fs::canonicalize(&old)
                        .ok()
                        .and_then(|path| crate::media_server::file_identity(&path));
                    let new_id = std::fs::canonicalize(&new)
                        .ok()
                        .and_then(|path| crate::media_server::file_identity(&path));
                    if old_id.is_none() || old_id != new_id {
                        return Err("derushDestinationIndexed".into());
                    }
                }
                Err(error) => return Err(error.to_string()),
            }
        }
    }
    header.source = replacement.to_path_buf();
    write_index(scene_dir, &header, &scenes)?;
    retired.insert(source.to_path_buf());
    retired.remove(replacement);
    write_retired_sources(scene_dir, &retired)
}

#[tauri::command]
pub(crate) async fn relink_derush_source(
    app: tauri::AppHandle,
    session_id: String,
    source: String,
    replacement: String,
) -> Result<(), String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    let dir = library_dir(&app)?;
    let semantic = crate::test_paths::dir(&app, "local-data")?.join("semantic-index");
    tauri::async_runtime::spawn_blocking(move || {
        crate::require_media_reference(&app, &session_id, &replacement)?;
        let replacement = crate::canonical_video_preview_path(Path::new(&replacement))?;
        let mutation = app.state::<crate::semantic_search::LibraryMutation>();
        let _guard = mutation.0.lock().map_err(|e| e.to_string())?;
        require_idle_library(&app)?;
        reuse_moved_index(&dir, &semantic, Path::new(&source), &replacement)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn require_idle_library(app: &tauri::AppHandle) -> Result<(), String> {
    if app
        .state::<ShotJobs>()
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .is_some()
        || app
            .state::<crate::semantic_search::SemanticJobs>()
            .is_active()?
    {
        return Err(
            "Attendez la fin de l’analyse ou annulez-la pour modifier la bibliothèque.".into(),
        );
    }
    Ok(())
}

#[derive(Serialize)]
pub(crate) struct RemovalResult {
    removed: usize,
    skipped: usize,
    removed_sources: Vec<PathBuf>,
}

fn legacy_cut_cache(cache: &Path, source: &Path, stamp: SourceStamp, threshold: u8) -> PathBuf {
    let mut hash = Sha256::new();
    hash.update(b"scdet-v2");
    hash.update(source.as_os_str().as_encoded_bytes());
    hash.update(stamp.size.to_le_bytes());
    hash.update(format!("{:?}", stamp.modified).as_bytes());
    hash.update([threshold]);
    cache
        .join("shot-analysis")
        .join(format!("{:x}.json", hash.finalize()))
}

fn analysis_files(
    scene_dir: &Path,
    semantic_dir: &Path,
    cache: &Path,
    sources: &BTreeSet<PathBuf>,
) -> Vec<(PathBuf, Vec<(PathBuf, SourceStamp)>)> {
    let thumbnail_dir = cache.join("media-thumbnails");
    if !crate::owned_storage::directory_is_owned(scene_dir) {
        return Vec::new();
    }
    let models_owned = crate::owned_storage::directory_is_owned(semantic_dir);
    let thumbnails_owned = crate::owned_storage::directory_is_owned(&thumbnail_dir);
    let shot_cache_owned = crate::owned_storage::directory_is_owned(&cache.join("shot-analysis"));
    let restored_files: Vec<_> = pending_cut_files(scene_dir)
        .filter_map(|file| {
            let header = read_index_header(&mut BufReader::new(std::fs::File::open(&file).ok()?))?;
            Some((header.source, file))
        })
        .collect();
    let mut thumbnails = std::collections::HashMap::<String, Vec<PathBuf>>::new();
    if thumbnails_owned && let Ok(entries) = std::fs::read_dir(&thumbnail_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            if let Some((prefix, time)) = name
                .to_str()
                .and_then(|name| name.strip_suffix(".bmp"))
                .and_then(|name| name.rsplit_once('-'))
                && time.parse::<u64>().is_ok()
            {
                thumbnails
                    .entry(prefix.to_owned())
                    .or_default()
                    .push(entry.path());
            }
        }
    }
    sources
        .iter()
        .filter_map(|source| {
            let header = registered_header(scene_dir, source)?;
            let modified = header
                .stamp
                .modified
                .duration_since(SystemTime::UNIX_EPOCH)
                .ok()?
                .as_nanos();
            let thumbnail =
                crate::video_thumbnail_cache_key_at(source, header.stamp.size, modified, 0.0);
            let mut files = if models_owned {
                model_index_paths(semantic_dir, source)
            } else {
                Vec::new()
            };
            if shot_cache_owned {
                files.push(legacy_cut_cache(
                    cache,
                    &header.source,
                    header.stamp,
                    header.threshold,
                ));
            }
            if let Some(paths) = thumbnail
                .strip_suffix("-0.bmp")
                .and_then(|key| thumbnails.remove(key))
            {
                files.extend(paths);
            }
            files.extend(
                restored_files
                    .iter()
                    .filter(|(candidate, _)| candidate == source)
                    .map(|(_, file)| file.clone()),
            );
            files.push(index_path(scene_dir, source));
            files.sort_unstable_by(|a, b| {
                (a.extension().is_some_and(|ext| ext == "amvindex"), a)
                    .cmp(&(b.extension().is_some_and(|ext| ext == "amvindex"), b))
            });
            let files = files
                .into_iter()
                .filter_map(|file| {
                    crate::owned_storage::file_size(&file)?;
                    let stamp = SourceStamp::read(&file).ok()?;
                    Some((file, stamp))
                })
                .collect();
            Some((source.clone(), files))
        })
        .collect()
}

#[tauri::command]
pub(crate) async fn remove_indexed_sources(
    app: tauri::AppHandle,
    sources: Vec<String>,
    locale: String,
) -> Result<RemovalResult, String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    let sources = source_selection(sources)?;
    let scene_dir = library_dir(&app)?;
    let semantic_dir = crate::test_paths::dir(&app, "local-data")?.join("semantic-index");
    let cache = crate::test_paths::dir(&app, "cache")?;
    tauri::async_runtime::spawn_blocking(move || {
        let mutation = app.state::<crate::semantic_search::LibraryMutation>();
        let planned = {
            let _guard = mutation.0.lock().map_err(|e| e.to_string())?;
            require_idle_library(&app)?;
            analysis_files(&scene_dir, &semantic_dir, &cache, &sources)
        };
        let skipped = sources.len() - planned.len();
        let bytes = planned.iter().flat_map(|(_, files)| files).fold(0u64, |sum, (_, stamp)| sum.saturating_add(stamp.size));
        let french = locale == "fr";
        let description = if french {
            format!("Mettre à la corbeille les analyses de {} vidéo(s) et les miniatures associées ? Les références des projets et les médias d’origine sont conservés.", planned.len())
        } else {
            format!("Move the analyses and thumbnails for {} video(s) to the trash? Project references and original media are kept.", planned.len())
        };
        if planned.is_empty() || !crate::owned_storage::confirm_trash(&app, &description, bytes, french) {
            return Ok(RemovalResult { removed: 0, skipped, removed_sources: Vec::new() });
        }
        let _guard = mutation.0.lock().map_err(|e| e.to_string())?;
        require_idle_library(&app)?;
        if analysis_files(&scene_dir, &semantic_dir, &cache, &sources) != planned {
            return Err("storagePlanChanged".into());
        }
        let mut removed_sources = Vec::new();
        let mut retired = retired_sources(&scene_dir)?;
        for (source, files) in planned {
            for (file, _) in files {
                crate::owned_storage::trash(&file)?;
            }
            retired.remove(&source);
            removed_sources.push(source);
        }
        write_retired_sources(&scene_dir, &retired)?;
        Ok(RemovalResult {
            removed: removed_sources.len(),
            skipped,
            removed_sources,
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(Default)]
pub(crate) struct ShotJobs(Mutex<Option<Job>>);

impl ShotJobs {
    pub(crate) fn cancel_all(&self) {
        if let Ok(active) = self.0.lock() {
            if let Some(job) = active.as_ref() {
                job.cancelled.store(true, Ordering::Relaxed);
            }
        }
    }
}

struct Job {
    owner: String,
    id: uuid::Uuid,
    cancelled: std::sync::Arc<AtomicBool>,
}

struct Reservation(tauri::AppHandle);

impl Drop for Reservation {
    fn drop(&mut self) {
        if let Ok(mut active) = self.0.state::<ShotJobs>().0.lock() {
            *active = None;
        }
    }
}

#[tauri::command]
pub(crate) async fn analyze_video_shots(
    window: tauri::WebviewWindow,
    source: String,
    session_id: String,
    request_id: String,
    engine: Option<ShotEngine>,
    threshold: Option<u8>,
    library_only: Option<bool>,
    force: Option<bool>,
    enrich: Option<bool>,
    existing_cuts: Option<bool>,
    narrative: Option<bool>,
    on_progress: Channel<ShotProgress>,
) -> Result<ShotAnalysis, String> {
    let _work = crate::app_updates::AppUpdates::begin_work(window.app_handle())?;
    let threshold = threshold.unwrap_or(10);
    if !(1..=100).contains(&threshold) {
        return Err("Le seuil doit être compris entre 1 et 100.".into());
    }
    let id = uuid::Uuid::parse_str(&request_id).map_err(|_| "Identifiant d’analyse invalide.")?;
    let app = window.app_handle().clone();
    let owner = window.label().to_owned();
    let cancelled = std::sync::Arc::new(AtomicBool::new(false));
    {
        let mutation = app.state::<crate::semantic_search::LibraryMutation>();
        let _guard = mutation.0.lock().map_err(|e| e.to_string())?;
        let jobs = app.state::<ShotJobs>();
        let mut active = jobs.0.lock().map_err(|e| e.to_string())?;
        if active.is_some() {
            return Err("Une analyse de plans est déjà en cours.".into());
        }
        *active = Some(Job {
            id,
            owner: owner.clone(),
            cancelled: cancelled.clone(),
        });
    }
    let reservation = Reservation(app.clone());
    tauri::async_runtime::spawn_blocking(move || {
        let _reservation = reservation;
        if !library_only.unwrap_or(false) {
            app.state::<crate::local_agent::AgentState>().release_idle_cuda();
        }
        let check = || {
            if cancelled.load(Ordering::Relaxed)
                || app.get_webview_window(&owner).is_none()
                || !app
                    .state::<crate::ProjectSessions>()
                    .sessions
                    .lock()
                    .map_err(|e| e.to_string())?
                    .contains_key(&session_id)
            {
                return Err(CANCELLED.into());
            }
            Ok(())
        };
        check()?;
        crate::require_media_reference(&app, &session_id, &source)?;
        let path = crate::canonical_video_preview_path(Path::new(&source))?;
        if !crate::media_is_authorized(&app, &path, &session_id) {
            return Err("La vidéo n’est pas autorisée pour l’aperçu.".into());
        }
        let stamp = || SourceStamp::read(&path);
        let before = stamp().map_err(|e| e.to_string())?;
        let identity = crate::media_server::file_identity(&path);
        let requested_engine = engine.unwrap_or_default();
        let channel = on_progress.clone();
        let force = force.unwrap_or(false);
        let library_only = library_only.unwrap_or(false);
        let enrich = enrich.unwrap_or(true);
        let existing_cuts = existing_cuts.unwrap_or(false);
        if force && library_only {
            return Err("La restauration ne modifie pas les index.".into());
        }
        let cache = (!force && requested_engine == ShotEngine::FfmpegScdet).then(|| {
            let dir = crate::test_paths::dir(&app, "cache").ok()?;
            Some(legacy_cut_cache(&dir, &path, before, threshold))
        }).flatten();
        let library = library_dir(&app)?;
        let cache_started = Instant::now();
        let mut previous = read_current_index(&index_path(&library, &path), &path, before)
            .filter(|(header, _)| header.identity.is_none() || header.identity == identity);
        let same_detection = !force && previous.as_ref().is_some_and(|(header, _)| {
            header.threshold == threshold && (library_only || existing_cuts || header.engine == requested_engine)
        });
        let stored = if same_detection { previous.take() } else { None };
        let save_identity = !library_only && identity.is_some()
            && stored.as_ref().is_some_and(|(header, _)| header.identity.is_none());
        crate::analysis_worker::profile("Dérushage · lecture du cache des plans", cache_started);
        if (library_only || existing_cuts) && stored.is_none() {
            return Err(
                "L’index de cette vidéo a changé ou est illisible. Réindexe la source.".into(),
            );
        }
        let mut durable = stored.is_some();
        let engine = stored.as_ref().map_or(requested_engine, |(header, _)| header.engine);
        let stored_content_threshold = stored.as_ref().and_then(|(header, _)| header.content_threshold);
        let (mut visual_revision, mut scenes, cached) = match stored {
            Some((header, scenes)) => (header.visual_revision, scenes, true),
            None => match engine {
                ShotEngine::FfmpegScdet => match cache.as_deref().and_then(read_cached_scenes) {
                    Some(scenes) => (None, scenes, true),
                    None => (None, scan(&path, threshold, &check, move |progress| {
                        let _ = channel.send(progress);
                    })?, false),
                },
                _ => {
                    let root = crate::test_paths::dir(&app, "local-data")?;
                    let cache = crate::test_paths::dir(&app, "cache")?;
                    let (scenes, visual) = scan_amv_tools(&path, &root, &cache, engine, threshold, enrich, &check, move |progress| {
                        let _ = channel.send(progress);
                    })?;
                    (visual.then_some(visual_analysis::REVISION), scenes, false)
                }
            },
        };
        let content_threshold = if durable {
            stored_content_threshold
        } else if let Some((header, old)) = previous.filter(|(_, old)| same_cut_ranges(old, &scenes)) {
            // These sample frames are identical, so retain the signature and any
            // current motion measurements even when detection settings changed.
            if visual_revision != Some(visual_analysis::REVISION)
                && header.visual_revision == Some(visual_analysis::REVISION)
            {
                for (scene, saved) in scenes.iter_mut().zip(old) {
                    scene.visual = saved.visual;
                }
                visual_revision = header.visual_revision;
            }
            let value = header.content_threshold.unwrap_or(header.threshold);
            (value != threshold).then_some(value)
        } else {
            None
        };
        let publish = |scenes: &[SceneRange], visual_revision| -> Result<(), String> {
            check()?;
            let mutation = app.state::<crate::semantic_search::LibraryMutation>();
            let _guard = mutation.0.lock().map_err(|e| e.to_string())?;
            check()?;
            if stamp().map_err(|e| e.to_string())? != before
                || crate::media_server::file_identity(&path) != identity {
                return Err("La vidéo a changé pendant l’analyse.".into());
            }
            let started = Instant::now();
            let result = write_index(
                &library,
                &IndexHeader {
                    source: path.clone(),
                    stamp: before,
                    revision: INDEX_REVISION,
                    threshold,
                    content_threshold,
                    engine,
                    count: scenes.len(),
                    visual_revision,
                    identity,
                },
                scenes,
            );
            crate::analysis_worker::profile("Dérushage · écriture du cache des plans", started);
            result
        };
        let mut visual_warning = None;
        let mut enriched = false;
        if !library_only && enrich && visual_revision != Some(visual_analysis::REVISION) {
            // These cuts are finished. Keep them if the separate Search+ pass is cancelled.
            if !durable {
                publish(&scenes, visual_revision)?;
                durable = true;
            }
            let bounds: Vec<_> = scenes.iter().map(|s| (s.start_us, s.end_us)).collect();
            let root = crate::test_paths::dir(&app, "local-data")?;
            let cache = crate::test_paths::dir(&app, "cache")?;
            let metrics = visual_analysis::analyze(&path, &root, &cache, &bounds, INPUT_OPTIONS, &check, || {
                let _ = on_progress.send(ShotProgress { analyzed_us: 0, end_us: 0, visual: true, metadata: false, cpu_fallback: false });
            });
            check()?;
            match metrics {
                Ok(Some(metrics)) => {
                    for (scene, metrics) in scenes.iter_mut().zip(metrics) {
                        scene.visual = metrics;
                    }
                    if serde_json::to_vec(&scenes).is_ok_and(|data| data.len() <= MAX_CACHE_BYTES) {
                        visual_revision = Some(visual_analysis::REVISION);
                        enriched = true;
                    } else {
                        for scene in &mut scenes {
                            scene.visual = None;
                        }
                        visual_warning = Some("L’index visuel dépasse la taille autorisée.".into());
                    }
                }
                Ok(None) => visual_warning = Some("Pour utiliser Search+, installez le module visuel dans Paramètres → Mouvement et intensité.".into()),
                Err(error) => visual_warning = Some(format!("Analyse du mouvement indisponible : {error}")),
            }
        }
        if stamp().map_err(|e| e.to_string())? != before {
            return Err("La vidéo a changé pendant l’analyse.".into());
        }
        check()?;
        if !durable || enriched || save_identity {
            publish(&scenes, visual_revision)?;
        }
        if let Some(last) = scenes.last() {
            let _ = on_progress.send(ShotProgress {
                analyzed_us: last.end_us,
                end_us: last.end_us,
                visual: false,
                metadata: false,
                cpu_fallback: false,
            });
        }
        let root = crate::test_paths::dir(&app, "local-data")?;
        let semantic_dir = root.join("semantic-index");
        let variant = crate::wd_tagger::selected(&root)
            .filter(|&variant| crate::wd_tagger::has_index(&semantic_dir, &path, variant));
        let layout = (variant.is_some() || narrative == Some(true))
            .then(|| build_layout(path.clone(), before, content_threshold.unwrap_or(threshold), &scenes)).flatten();
        let tags = variant.and_then(|variant| {
            crate::wd_tagger::read(&semantic_dir, layout.as_ref()?, variant)
        });
        let adjacent = layout.as_ref().filter(|_| narrative == Some(true))
            .and_then(|layout| crate::semantic_search::adjacent_similarities(&semantic_dir, layout));
        check()?;
        let mut tags = tags.into_iter().flatten();
        let mut adjacent = adjacent.into_iter().flatten();
        Ok(ShotAnalysis {
            schema_version: 2,
            engine,
            source,
            cached,
            visual_warning,
            semantic_count: crate::semantic_search::embedding_count(&app, &path),
            visual_ready: visual_revision == Some(visual_analysis::REVISION),
            scenes: scenes.into_iter().map(|range| AnalyzedScene {
                range,
                content: tags.next().flatten(),
                previous_similarity: adjacent.next().flatten(),
            }).collect(),
        })
    })
    .await
    .map_err(|e| format!("Analyse des plans interrompue : {e}"))?
}

const MAX_CACHE_BYTES: usize = 8 * 1024 * 1024;

fn read_cached_scenes(path: &Path) -> Option<Vec<SceneRange>> {
    read_scenes_json(std::fs::File::open(path).ok()?)
}

fn read_scenes_json(file: impl Read) -> Option<Vec<SceneRange>> {
    let (bytes, truncated) =
        drain_bounded(file.take(MAX_CACHE_BYTES as u64 + 1), MAX_CACHE_BYTES).ok()?;
    if truncated {
        return None;
    }
    let scenes: Vec<SceneRange> = serde_json::from_slice(&bytes).ok()?;
    (!scenes.is_empty()
        && scenes.len() <= MAX_CUTS + 1
        && scenes.iter().all(|s| {
            s.start_us >= 0
                && s.end_us > s.start_us
                && s.end_us <= 1_000_000_000_000_000
                && s.visual_change
                    .is_none_or(|score| (0.0..=100.0).contains(&score))
                && s.visual.as_ref().is_none_or(VisualMetrics::valid)
        })
        && scenes.windows(2).all(|s| s[0].end_us == s[1].start_us))
    .then_some(scenes)
}

#[tauri::command]
pub(crate) async fn pick_shot_folder(
    window: tauri::WebviewWindow,
    title: String,
    session_id: String,
) -> Result<Vec<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    tauri::async_runtime::spawn_blocking(move || {
        let Some(folder) = window.dialog().file().set_parent(&window).set_title(title).blocking_pick_folder() else {
            return Ok(Vec::new());
        };
        let folder = folder.into_path().map_err(|e| e.to_string())?;
        let folder = crate::canonical_local_media_path(&folder).map_err(|e| e.to_string())?;
        let mut paths = Vec::new();
        for entry in std::fs::read_dir(folder).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
                continue;
            }
            let path = entry.path();
            if path.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| {
                matches!(ext.to_ascii_lowercase().as_str(), "mp4" | "mkv" | "mov" | "avi" | "webm" | "m4v")
            }) {
                if paths.len() == 500 {
                    return Err("Ce dossier contient plus de 500 vidéos. Sélectionnez des fichiers ou un dossier plus petit.".into());
                }
                if let Ok(path) = path.into_os_string().into_string() {
                    crate::add_approved_media_path(window.app_handle(), &session_id, Path::new(&path))?;
                    paths.push(path);
                }
            }
        }
        paths.sort_unstable();
        Ok(paths)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) fn cancel_video_shots(
    window: tauri::WebviewWindow,
    jobs: tauri::State<'_, ShotJobs>,
    request_id: String,
) -> Result<bool, String> {
    let id = uuid::Uuid::parse_str(&request_id).map_err(|_| "Identifiant d’analyse invalide.")?;
    let active = jobs.0.lock().map_err(|e| e.to_string())?;
    Ok(active.as_ref().is_some_and(|job| {
        if job.id != id || job.owner != window.label() {
            return false;
        }
        job.cancelled.store(true, Ordering::Relaxed);
        true
    }))
}

struct VideoTiming {
    origin: i64,
    end_us: i64,
    expected_last: Option<i64>,
    pixel_format: Option<&'static str>,
}

fn probe_timing(
    path: &Path,
    check: &impl Fn() -> Result<(), String>,
) -> Result<VideoTiming, String> {
    let mut probe = media_command("ffprobe")?;
    probe
        .args(["-v", "error"])
        .args(INPUT_OPTIONS)
        .args([
            "-select_streams",
            "V:0",
            "-show_entries",
            "stream=start_time,duration,pix_fmt:format=start_time",
            "-of",
            "json",
        ])
        .arg(path);
    let timing = run(
        &mut probe,
        "FFprobe (dérushage)",
        Some(PROBE_TIMEOUT),
        check,
        |pipe| {
            let (bytes, truncated) = drain_bounded(pipe, 32 * 1024)?;
            if truncated {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Métadonnées trop longues.",
                ));
            }
            Ok(bytes)
        },
    )?;
    let timing: serde_json::Value = serde_json::from_slice(&timing).map_err(|e| e.to_string())?;
    let stream = timing["streams"]
        .as_array()
        .and_then(|streams| streams.first())
        .ok_or("La source ne contient pas de flux vidéo.")?;
    let format = &timing["format"];
    let origin = format["start_time"].as_str().and_then(micros).unwrap_or(0);
    let stream_start = stream["start_time"].as_str().and_then(micros);
    let stream_duration = stream["duration"].as_str().and_then(micros);
    let (end_us, expected_last) = match (stream_start, stream_duration) {
        (Some(start), Some(duration)) if duration > 0 => (start - origin + duration, None),
        _ => {
            let mut packets = media_command("ffprobe")?;
            packets
                .args(["-v", "error"])
                .args(INPUT_OPTIONS)
                .args([
                    "-select_streams",
                    "V:0",
                    "-show_packets",
                    "-show_entries",
                    "packet=pts_time,duration_time,flags",
                    "-of",
                    "compact",
                ])
                .arg(path);
            let (last, end) = run(
                &mut packets,
                "FFprobe (fin du flux vidéo)",
                None,
                check,
                |pipe| video_packet_end(BufReader::new(pipe)),
            )?;
            (end - origin, Some(last - origin))
        }
    };
    Ok(VideoTiming {
        origin,
        end_us,
        expected_last,
        pixel_format: match stream["pix_fmt"].as_str() {
            Some("yuv420p" | "yuvj420p" | "nv12") => Some("nv12"),
            Some("yuv420p10le" | "p010le") => Some("p010le"),
            _ => None,
        },
    })
}

fn scan(
    path: &Path,
    threshold: u8,
    check: impl Fn() -> Result<(), String>,
    progress: impl Fn(ShotProgress) + Send + 'static,
) -> Result<Vec<SceneRange>, String> {
    let VideoTiming {
        origin,
        end_us,
        expected_last,
        ..
    } = probe_timing(path, &check)?;

    let mut ffmpeg = media_command("ffmpeg")?;
    ffmpeg.args(["-nostdin", "-v", "error", "-xerror", "-copyts", "-threads", "2"])
        .args(INPUT_OPTIONS).arg("-i").arg(path).args([
            "-map", "0:V:0", "-an", "-sn", "-dn", "-filter_threads", "1",
            "-vf", &format!("scale=w='min(320,iw)':h='min(320,ih)':force_original_aspect_ratio=decrease:flags=area,settb=AVTB,scdet=threshold={threshold},metadata=print:key=lavfi.scd.score:file=-:direct=1"),
            "-fps_mode", "passthrough", "-f", "null", "-",
        ]);
    run(
        &mut ffmpeg,
        "FFmpeg (dérushage)",
        None,
        check,
        move |pipe| {
            read_scenes(
                BufReader::new(pipe),
                origin,
                end_us,
                expected_last,
                threshold,
                progress,
            )
        },
    )
}

#[derive(Deserialize)]
#[serde(untagged)]
enum CutEvent {
    Progress(ProgressTag, i64),
    Scene(SceneTag, i64, i64, Option<VisualMetrics>),
    Timing(TimingTag, i64, i64),
    Fallback(FallbackTag, u8),
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum ProgressTag {
    Progress,
}
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum SceneTag {
    Scene,
}
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum TimingTag {
    Timing,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum FallbackTag {
    Fallback,
}

fn scan_amv_tools(
    source: &Path,
    root: &Path,
    cache: &Path,
    engine: ShotEngine,
    threshold: u8,
    enrich: bool,
    check: &impl Fn() -> Result<(), String>,
    progress: impl Fn(ShotProgress) + Send + 'static,
) -> Result<(Vec<SceneRange>, bool), String> {
    let _visual = visual_analysis::reserve()?;
    let (visual_python, opencv_site) = visual_analysis::runtime(root)
        .ok_or("Installez le module visuel dans Paramètres → Mouvement et intensité.")?;
    if engine.hybrid() && !visual_analysis::supported_hybrid() {
        return Err("Ce build ne prend pas en charge le pack privé TransNetV2.".into());
    }
    let _runtime = engine
        .hybrid()
        .then(crate::ai_torch_runtime::reserve)
        .transpose()?;
    if engine.hybrid() {
        crate::analysis_worker::TAGGER.retire();
    }
    progress(ShotProgress {
        analyzed_us: 0,
        end_us: 0,
        visual: false,
        metadata: true,
        cpu_fallback: false,
    });
    let started = Instant::now();
    let timing = probe_timing(source, check)?;
    crate::analysis_worker::profile("FFprobe · durée et timestamps", started);
    let visual = enrich && timing.end_us <= visual_analysis::MAX_DURATION_US;
    let backend = if engine.nvdec() { "nvdec" } else { "cpu" };
    let ffmpeg = media_program("ffmpeg")?;
    let request = (
        source,
        backend,
        INPUT_OPTIONS,
        timing.origin,
        timing.end_us,
        threshold,
        visual,
        timing.pixel_format,
    );
    let python = match (engine.hybrid(), engine.nvdec()) {
        (true, true) => crate::ai_torch_runtime::python(&crate::ai_torch_runtime::cuda_path(root)),
        (true, false) => crate::ai_torch_runtime::cpu_python(root),
        (false, _) => visual_python,
    };
    let mut key = vec![
        cache.as_os_str().to_owned(),
        ffmpeg.as_os_str().to_owned(),
        python.as_os_str().to_owned(),
        opencv_site.as_os_str().to_owned(),
        backend.into(),
        engine.hybrid().to_string().into(),
    ];
    if engine.hybrid() {
        let weights = visual_analysis::weights(root);
        let metadata = std::fs::symlink_metadata(&weights)
            .map_err(|_| "Les poids TransNetV2 sont introuvables.")?;
        if !metadata.is_file() {
            return Err("Les poids TransNetV2 sont invalides.".into());
        }
        key.push(weights.into_os_string());
        key.push(
            format!(
                "{:?}",
                (
                    metadata.len(),
                    metadata.modified().map_err(|e| e.to_string())?
                )
            )
            .into(),
        );
    }
    let scenes = crate::analysis_worker::CUTS.request(
        key,
        || {
            if !python.is_file() {
                return Err(
                    "Ce profil nécessite le runtime Python correspondant (CPU ou CUDA).".into(),
                );
            }
            let scratch = crate::semantic_model::Scratch::new(cache)?;
            visual_analysis::write_worker_files(&scratch.0)?;
            for (name, content) in [
                (
                    "cuts_worker.py",
                    include_str!("../../workers/visual/cuts_worker.py"),
                ),
                (
                    "amv_tools_shotdetect.py",
                    include_str!("../../workers/visual/amv_tools_shotdetect.py"),
                ),
                (
                    "amv_tools_cutnet.py",
                    include_str!("../../workers/visual/amv_tools_cutnet.py"),
                ),
                (
                    "amv_tools_palette_gpu.py",
                    include_str!("../../workers/visual/amv_tools_palette_gpu.py"),
                ),
                ("analysis_protocol.py", crate::analysis_worker::PROTOCOL),
            ] {
                std::fs::write(scratch.0.join(name), content).map_err(|e| e.to_string())?;
            }
            let mut worker = python_command(&python);
            if engine.hybrid() {
                visual_analysis::stage_weights(
                    root,
                    &scratch.0.join("transnetv2.safetensors"),
                    check,
                )?;
                std::fs::write(
                    scratch.0.join("torch_device.py"),
                    crate::ai_torch_runtime::DEVICE_WORKER,
                )
                .map_err(|e| e.to_string())?;
                worker.env("AMV_CUTS_OPENCV_SITE", &opencv_site);
            } else {
                worker.env_remove("AMV_CUTS_OPENCV_SITE");
            }
            worker
                .env("AMV_CUTS_FFMPEG", &ffmpeg)
                .current_dir(&scratch.0)
                .env("OPENBLAS_NUM_THREADS", "1")
                .args(["-I", "-B", "cuts_worker.py", "--serve", backend]);
            Ok((worker, scratch))
        },
        &request,
        Duration::from_secs(3600),
        check,
        |pipe| read_amv_tools_cuts(BufReader::new(pipe), timing, progress),
    )?;
    Ok((scenes, visual))
}

fn read_amv_tools_cuts(
    mut reader: impl BufRead,
    timing: VideoTiming,
    progress: impl Fn(ShotProgress),
) -> io::Result<Vec<SceneRange>> {
    let mut scenes: Vec<SceneRange> = Vec::new();
    let mut last_progress = 0;
    let mut cpu_fallback = false;
    let mut finished = false;
    let mut line = String::new();
    loop {
        line.clear();
        if reader.by_ref().take(4096).read_line(&mut line)? == 0 {
            break;
        }
        if finished || !line.ends_with('\n') {
            return Err(io::Error::other(
                "Sortie AMV Tools incomplète ou trop longue.",
            ));
        }
        match serde_json::from_str::<CutEvent>(&line)? {
            CutEvent::Fallback(_, 0)
                if !cpu_fallback && scenes.is_empty() && last_progress == 0 =>
            {
                cpu_fallback = true;
                progress(ShotProgress {
                    analyzed_us: 0,
                    end_us: timing.end_us,
                    visual: false,
                    metadata: false,
                    cpu_fallback,
                });
            }
            CutEvent::Progress(_, at) if (last_progress..timing.end_us).contains(&at) => {
                last_progress = at;
                progress(ShotProgress {
                    analyzed_us: at,
                    end_us: timing.end_us,
                    visual: false,
                    metadata: false,
                    cpu_fallback,
                });
            }
            CutEvent::Scene(_, start, end, visual)
                if start >= 0
                    && end > start
                    && end <= timing.end_us
                    && scenes.len() <= MAX_CUTS
                    && scenes
                        .last()
                        .is_none_or(|previous| previous.end_us == start)
                    && visual.as_ref().is_none_or(VisualMetrics::valid) =>
            {
                scenes.push(SceneRange {
                    start_us: start,
                    end_us: end,
                    visual_change: None,
                    visual,
                });
            }
            CutEvent::Timing(_, first, last)
                if first <= last
                    && last < timing.end_us
                    && timing
                        .expected_last
                        .is_none_or(|expected| last.abs_diff(expected) <= 1)
                    && scenes
                        .first()
                        .is_some_and(|scene| scene.start_us == first.max(0))
                    && scenes.last().is_some_and(|scene| {
                        scene.end_us == timing.end_us && scene.start_us <= last
                    }) =>
            {
                finished = true;
            }
            _ => {
                return Err(io::Error::other(
                    "Résultat AMV Tools incohérent avec la source vidéo.",
                ));
            }
        }
    }
    if !finished {
        return Err(io::Error::other("L’analyse AMV Tools est incomplète."));
    }
    Ok(scenes)
}

pub(crate) fn micros(value: &str) -> Option<i64> {
    let seconds = value.parse::<f64>().ok()?;
    (seconds.is_finite() && seconds.abs() <= 1e9).then(|| (seconds * 1e6).round() as i64)
}

fn video_packet_end(reader: impl BufRead) -> io::Result<(i64, i64)> {
    let invalid = |message| io::Error::new(io::ErrorKind::InvalidData, message);
    // Packets arrive in decode order. Use the greatest presentation timestamp.
    let mut latest: Option<(i64, Option<i64>)> = None;
    for line in reader.lines() {
        let line = line?;
        let Some(packet) = line.strip_prefix("packet|") else {
            continue;
        };
        let mut pts = None;
        let mut duration = None;
        let mut discard = false;
        for field in packet.split('|') {
            if let Some(value) = field.strip_prefix("pts_time=") {
                pts = micros(value);
            } else if let Some(value) = field.strip_prefix("duration_time=") {
                duration = micros(value).filter(|duration| *duration > 0);
            } else if let Some(flags) = field.strip_prefix("flags=") {
                discard = flags.contains('D');
            }
        }
        if discard {
            continue;
        }
        if let Some(pts) = pts
            && latest.is_none_or(|(previous, _)| pts >= previous)
        {
            latest = Some((pts, duration));
        }
    }
    let (pts, Some(duration)) = latest.ok_or_else(|| invalid("Aucun paquet vidéo horodaté."))?
    else {
        return Err(invalid(
            "La durée de la dernière image vidéo est indisponible.",
        ));
    };
    Ok((pts, pts + duration))
}

fn read_scenes(
    reader: impl BufRead,
    origin: i64,
    end_us: i64,
    expected_last: Option<i64>,
    threshold: u8,
    progress: impl Fn(ShotProgress),
) -> io::Result<Vec<SceneRange>> {
    let invalid = |message| io::Error::new(io::ErrorKind::InvalidData, message);
    let mut pts = None;
    let mut last = None;
    let mut start = 0;
    let mut scenes = Vec::new();
    let mut reported = Instant::now();
    let mut change_sum = 0.0;
    let mut change_samples = 0_u64;
    for line in reader.lines() {
        let line = line?;
        if line.starts_with("frame:") {
            pts = Some(
                line.split_whitespace()
                    .find_map(|field| field.strip_prefix("pts:"))
                    .and_then(|value| value.parse::<i64>().ok())
                    .and_then(|value| value.checked_sub(origin))
                    .ok_or_else(|| invalid("Timestamp vidéo absent ou invalide."))?,
            );
        } else if let Some(score) = line.strip_prefix("lavfi.scd.score=") {
            let time = pts
                .take()
                .ok_or_else(|| invalid("Score sans timestamp vidéo."))?;
            let score = score
                .parse::<f64>()
                .ok()
                .filter(|s| (0.0..=100.0).contains(s))
                .ok_or_else(|| invalid("Score de coupe invalide."))?;
            if last.is_some_and(|previous| time < previous) || time >= end_us {
                return Err(invalid(
                    "Horodatage vidéo incohérent avec la durée de la source.",
                ));
            }
            if last.is_none() {
                start = time.max(0);
            } else if score >= f64::from(threshold) && time > start {
                if scenes.len() == MAX_CUTS {
                    return Err(invalid("La vidéo contient trop de changements de plans."));
                }
                scenes.push(SceneRange {
                    start_us: start,
                    end_us: time,
                    visual_change: (change_samples > 0).then(|| change_sum / change_samples as f64),
                    visual: None,
                });
                start = time;
                change_sum = 0.0;
                change_samples = 0;
            } else if time >= start {
                change_sum += score;
                change_samples += 1;
            }
            last = Some(time);
            if reported.elapsed() >= Duration::from_millis(250) {
                progress(ShotProgress {
                    analyzed_us: time.max(0),
                    end_us,
                    visual: false,
                    metadata: false,
                    cpu_fallback: false,
                });
                reported = Instant::now();
            }
        }
    }
    if last.is_none() {
        return Err(invalid("Aucune image vidéo analysée."));
    }
    if let Some(expected) = expected_last
        && last.is_none_or(|last| last.abs_diff(expected) > 1)
    {
        return Err(invalid(
            "Le dernier paquet vidéo ne correspond pas à la dernière image décodée.",
        ));
    }
    scenes.push(SceneRange {
        start_us: start,
        end_us,
        visual_change: (change_samples > 0).then(|| change_sum / change_samples as f64),
        visual: None,
    });
    Ok(scenes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::semantic_search;

    #[test]
    #[ignore = "Génère un catalogue synthétique réservé au profil Tauri isolé."]
    fn seed_large_library_for_isolated_tauri() {
        let root = std::env::var_os("AMV_TEST_ROOT")
            .map(PathBuf::from)
            .expect("AMV_TEST_ROOT doit désigner le profil isolé.");
        let marker: serde_json::Value = serde_json::from_slice(
            &std::fs::read(root.join("profile-marker.json")).expect("Marqueur isolé requis."),
        )
        .expect("Marqueur de profil invalide.");
        let marked_root = marker["root"].as_str().expect("Chemin de profil absent.");
        assert_eq!(
            std::fs::canonicalize(marked_root).unwrap(),
            std::fs::canonicalize(&root).unwrap()
        );
        let media_dir = root.join("media").join("library").join("Anime test");
        let scene_dir = root.join("local-data").join("scene-library");
        std::fs::create_dir_all(&media_dir).unwrap();
        std::fs::create_dir_all(&scene_dir).unwrap();

        for index in 0..990 {
            let source = media_dir.join(format!("Episode {index:04}.mp4"));
            std::fs::write(&source, b"synthetic placeholder; never decoded").unwrap();
            let stamp = SourceStamp::read(&source).unwrap();
            let count = if index < 59 { 2 } else { 1 };
            let scenes = (0..count)
                .map(|part| SceneRange {
                    start_us: part * 1_000_000,
                    end_us: (part + 1) * 1_000_000,
                    visual_change: None,
                    visual: None,
                })
                .collect::<Vec<_>>();
            write_index(
                &scene_dir,
                &IndexHeader {
                    source,
                    stamp,
                    revision: INDEX_REVISION,
                    threshold: 10,
                    content_threshold: None,
                    engine: ShotEngine::FfmpegScdet,
                    count: scenes.len(),
                    visual_revision: None,
                    identity: None,
                },
                &scenes,
            )
            .unwrap();
        }
        let files = index_files(&scene_dir).unwrap();
        assert_eq!(files.len(), 990);
        let plans = files
            .iter()
            .filter_map(|(path, _)| {
                read_index_header(&mut BufReader::new(std::fs::File::open(path).ok()?))
            })
            .map(|header| header.count)
            .sum::<usize>();
        assert_eq!(plans, 1_049);
    }

    #[test]
    fn trash_plan_only_contains_owned_derivatives() {
        let root =
            std::env::temp_dir().join(format!("amv-library-remove-{}", uuid::Uuid::new_v4()));
        let scene_dir = root.join("scenes");
        let semantic_dir = root.join("semantic");
        let source = root.join("episode.mp4");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(&source, b"original media bytes").unwrap();
        let stamp = SourceStamp::read(&source).unwrap();
        let header = IndexHeader {
            source: source.clone(),
            stamp,
            revision: INDEX_REVISION,
            threshold: 10,
            content_threshold: None,
            engine: ShotEngine::FfmpegScdet,
            count: 1,
            visual_revision: Some(visual_analysis::REVISION),
            identity: None,
        };
        write_index(
            &scene_dir,
            &header,
            &[SceneRange {
                start_us: 0,
                end_us: 1_000_000,
                visual_change: None,
                visual: None,
            }],
        )
        .unwrap();
        std::fs::create_dir_all(&semantic_dir).unwrap();
        let semantic_key = Sha256::digest(source.as_os_str().as_encoded_bytes());
        let semantic_path = semantic_dir.join(format!("{semantic_key:x}.amvsemantic"));
        std::fs::write(&semantic_path, b"derived embedding").unwrap();

        let unrelated = semantic_dir.join("personal.txt");
        std::fs::write(&unrelated, b"unrelated").unwrap();
        let requested = BTreeSet::from([source.clone(), unrelated]);
        let plan = analysis_files(&scene_dir, &semantic_dir, &root.join("cache"), &requested);
        assert_eq!(plan.len(), 1);
        assert_eq!(plan[0].0, source);
        assert_eq!(
            plan[0]
                .1
                .iter()
                .map(|(path, _)| path.clone())
                .collect::<Vec<_>>(),
            [semantic_path, index_path(&scene_dir, &source)]
        );
        assert_eq!(std::fs::read(&source).unwrap(), b"original media bytes");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn retired_and_interrupted_indexes_survive_catalogue_reopen() {
        let scratch = crate::semantic_model::Scratch::new(&std::env::temp_dir()).unwrap();
        let directory = scratch.0.join("catalogue");
        let source = scratch.0.join("episode.mkv");
        std::fs::write(&source, b"video").unwrap();
        let source = crate::canonical_local_media_path(&source).unwrap();
        let header = IndexHeader {
            source: source.clone(),
            stamp: SourceStamp::read(&source).unwrap(),
            revision: INDEX_REVISION,
            threshold: 40,
            content_threshold: None,
            engine: ShotEngine::FfmpegScdet,
            count: 1,
            visual_revision: None,
            identity: None,
        };
        let scene = SceneRange {
            start_us: 0,
            end_us: 1_000_000,
            visual_change: None,
            visual: None,
        };
        write_index(&directory, &header, &[scene]).unwrap();
        let index = index_path(&directory, &source);
        let pending = directory.join(format!(".scene-index-{}.tmp", uuid::Uuid::new_v4()));
        std::fs::rename(&index, &pending).unwrap();
        recover_pending_cuts(&directory);
        assert!(index.is_file());
        assert!(
            pending.is_file(),
            "The original interrupted write stays available"
        );
        write_retired_sources(&directory, &BTreeSet::from([source.clone()])).unwrap();
        assert!(retired_sources(&directory).unwrap().contains(&source));
        assert!(semantic_layout(&index, Some(&source)).is_some());
        write_retired_sources(&directory, &BTreeSet::new()).unwrap();
        assert!(retired_sources(&directory).unwrap().is_empty());
    }

    #[cfg(any(windows, target_os = "linux"))]
    #[test]
    fn relocating_the_same_file_preserves_model_keys_without_accepting_a_copy() {
        let scratch = crate::semantic_model::Scratch::new(&std::env::temp_dir()).unwrap();
        let directory = scratch.0.join("catalogue");
        let models = scratch.0.join("models");
        std::fs::create_dir(&models).unwrap();
        let origin = scratch.0.join("episode.mkv");
        std::fs::write(&origin, b"video").unwrap();
        let origin = crate::canonical_local_media_path(&origin).unwrap();
        let identity = crate::media_server::file_identity(&origin);
        assert!(identity.is_some());
        let header = IndexHeader {
            source: origin.clone(),
            stamp: SourceStamp::read(&origin).unwrap(),
            revision: INDEX_REVISION,
            threshold: 40,
            content_threshold: None,
            engine: ShotEngine::FfmpegScdet,
            count: 1,
            visual_revision: None,
            identity,
        };
        let scene = SceneRange {
            start_us: 0,
            end_us: 1_000_000,
            visual_change: Some(0.5),
            visual: None,
        };
        write_index(&directory, &header, &[scene]).unwrap();
        let signature = semantic_layout(&index_path(&directory, &origin), Some(&origin))
            .unwrap()
            .signature;
        let copy = scratch.0.join("copy.mkv");
        std::fs::copy(&origin, &copy).unwrap();
        let copy = crate::canonical_local_media_path(&copy).unwrap();
        assert_eq!(
            reuse_moved_index(&directory, &models, &origin, &copy).unwrap_err(),
            "derushIdentityMismatch"
        );
        for path in model_index_paths(&models, &origin) {
            std::fs::write(path, b"cached model result").unwrap();
        }
        let moved = scratch.0.join("renamed.mkv");
        std::fs::rename(&origin, &moved).unwrap();
        let moved = crate::canonical_local_media_path(&moved).unwrap();
        reuse_moved_index(&directory, &models, &origin, &moved).unwrap();
        assert_eq!(
            semantic_layout(&index_path(&directory, &moved), Some(&moved))
                .unwrap()
                .signature,
            signature
        );
        assert!(retired_sources(&directory).unwrap().contains(&origin));
        assert!(index_path(&directory, &origin).is_file());
        for path in model_index_paths(&models, &moved) {
            assert_eq!(std::fs::read(path).unwrap(), b"cached model result");
        }
    }

    #[test]
    fn application_shutdown_marks_shot_analysis_for_cancellation() {
        let jobs = ShotJobs::default();
        let cancelled = std::sync::Arc::new(AtomicBool::new(false));
        *jobs.0.lock().unwrap() = Some(Job {
            owner: "main".into(),
            id: uuid::Uuid::new_v4(),
            cancelled: cancelled.clone(),
        });
        jobs.cancel_all();
        assert!(cancelled.load(Ordering::Relaxed));
    }

    struct Fixture(std::path::PathBuf);

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    #[test]
    fn last_packet_uses_presentation_order_and_requires_a_duration() {
        let rows = "packet|pts_time=8.400000|duration_time=0.040000|flags=__\n\
                    packet|pts_time=8.360000|duration_time=0.040000|flags=__\n\
                    packet|pts_time=9.000000|duration_time=0.040000|flags=_D";
        assert_eq!(
            video_packet_end(rows.as_bytes()).unwrap(),
            (8_400_000, 8_440_000)
        );
        let missing = "packet|pts_time=8.450000|duration_time=N/A|flags=__";
        assert!(video_packet_end(format!("{rows}\n{missing}").as_bytes()).is_err());
    }

    #[test]
    fn durable_index_survives_reopen_and_invalidates_only_changed_source_or_settings() {
        let dir = std::env::temp_dir().join(format!("amv-library-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let source = dir.join("episode.mp4");
        std::fs::write(&source, [1]).unwrap();
        let stamp = SourceStamp::read(&source).unwrap();
        let scenes = [SceneRange {
            start_us: 0,
            end_us: 1_000_000,
            visual_change: Some(2.0),
            visual: None,
        }];
        let mut header = IndexHeader {
            source: source.clone(),
            stamp,
            revision: INDEX_REVISION,
            threshold: 10,
            content_threshold: None,
            engine: ShotEngine::FfmpegScdet,
            count: scenes.len(),
            visual_revision: None,
            identity: None,
        };
        write_index(&dir, &header, &scenes).unwrap();
        let index = index_path(&dir, &source);
        assert_eq!(index_files(&dir).unwrap().len(), 1);
        assert_eq!(
            read_index(&index, &source, stamp, 10).unwrap().1[0].visual_change,
            Some(2.0)
        );
        assert!(read_index(&index, &source, stamp, 11).is_none());
        std::fs::write(&source, [2, 3]).unwrap();
        assert!(read_index(&index, &source, SourceStamp::read(&source).unwrap(), 10).is_none());
        header.revision += 1;
        write_index(&dir, &header, &scenes).unwrap();
        assert!(read_index(&index, &source, stamp, 10).is_none());
        std::fs::remove_file(index).unwrap();
        std::fs::remove_file(source).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn unchanged_boundaries_keep_both_content_caches_after_reopen() {
        let directory = crate::semantic_model::Scratch::new(&std::env::temp_dir()).unwrap();
        let cuts = directory.0.join("cuts");
        let contents = directory.0.join("contents");
        let source = directory.0.join("example.mp4");
        std::fs::write(&source, b"synthetic source").unwrap();
        let source = source.canonicalize().unwrap();
        let stamp = SourceStamp::read(&source).unwrap();
        let scene = SceneRange {
            start_us: 0,
            end_us: 150_000,
            visual_change: None,
            visual: None,
        };
        let mut header = IndexHeader {
            source: source.clone(),
            stamp,
            revision: INDEX_REVISION,
            threshold: 10,
            content_threshold: None,
            engine: ShotEngine::FfmpegScdet,
            count: 1,
            visual_revision: None,
            identity: None,
        };
        write_index(&cuts, &header, std::slice::from_ref(&scene)).unwrap();
        let file = index_path(&cuts, &source);
        let old_layout = semantic_layout(&file, Some(&source)).unwrap();
        let mut vector = vec![0.0; crate::semantic_model::DIMENSIONS];
        vector[0] = 1.0;
        semantic_search::publish(&contents, &old_layout, &vec![vec![vector]]).unwrap();
        let tag = serde_json::from_value(serde_json::json!({
            "samples": 1, "tags": [], "fingerprints": ["0000000000000001"],
        }))
        .unwrap();
        crate::wd_tagger::publish(
            &contents,
            &old_layout,
            crate::wd_tagger::Variant::Vit,
            &vec![Some(tag)],
        )
        .unwrap();
        let old = read_current_index(&file, &source, stamp).unwrap();
        header.threshold = 25;
        assert!(same_cut_ranges(&old.1, std::slice::from_ref(&scene)));
        header.content_threshold = Some(old.0.threshold);
        write_index(&cuts, &header, std::slice::from_ref(&scene)).unwrap();
        let layout = semantic_layout(&file, Some(&source)).unwrap();
        assert_eq!(layout.signature, old_layout.signature);
        assert!(semantic_search::can_checkpoint(&contents, &layout));
        assert!(crate::wd_tagger::can_checkpoint(
            &contents,
            &layout,
            crate::wd_tagger::Variant::Vit
        ));
        assert_eq!(
            semantic_search::embedding_count_for_layout(&contents, &layout),
            1
        );
        assert_eq!(
            crate::wd_tagger::count(&contents, &layout, crate::wd_tagger::Variant::Vit),
            1
        );

        let different = SceneRange {
            end_us: 200_000,
            ..scene
        };
        assert!(!same_cut_ranges(&old.1, std::slice::from_ref(&different)));
        header.content_threshold = None;
        write_index(&cuts, &header, &[different]).unwrap();
        let changed = semantic_layout(&file, Some(&source)).unwrap();
        assert_ne!(changed.signature, old_layout.signature);
        assert!(!semantic_search::can_checkpoint(&contents, &changed));
        assert!(!crate::wd_tagger::can_checkpoint(
            &contents,
            &changed,
            crate::wd_tagger::Variant::Vit
        ));
        assert_eq!(
            semantic_search::embedding_count_for_layout(&contents, &changed),
            0
        );
        assert_eq!(
            crate::wd_tagger::count(&contents, &changed, crate::wd_tagger::Variant::Vit),
            0
        );
        assert_eq!(
            semantic_search::embedding_count_for_layout(&contents, &old_layout),
            1
        );
        assert_eq!(
            crate::wd_tagger::count(&contents, &old_layout, crate::wd_tagger::Variant::Vit),
            1
        );
    }

    #[test]
    fn hybrid_index_reopen_preserves_cuts_without_using_legacy_grayscale_as_color() {
        let directory = crate::semantic_model::Scratch::new(&std::env::temp_dir()).unwrap();
        let source = directory.0.join("source.mp4");
        std::fs::write(&source, [1]).unwrap();
        let stamp = SourceStamp::read(&source).unwrap();
        let header = IndexHeader {
            source: source.clone(),
            stamp,
            revision: INDEX_REVISION,
            threshold: 24,
            content_threshold: None,
            engine: ShotEngine::AmvToolsHybridNvdec,
            count: 3,
            visual_revision: Some(visual_analysis::REVISION),
            identity: None,
        };
        let scenes: Vec<SceneRange> = [("#aAaAaA", false), ("#101010", true), ("#b01020", false)]
            .into_iter()
            .enumerate()
            .map(|(index, (rgb, preserves_color))| {
                serde_json::from_value(serde_json::json!({
                    "start_us": index * 1_000_000,
                    "end_us": (index + 1) * 1_000_000,
                    "visual": {
                        "intensity": 0.4, "brightness": 0.5, "contrast": 0.2,
                        "palette": [[rgb, 1.0, "gray"]], "palette_device": "cuda",
                        "palette_preserves_color": preserves_color,
                    },
                }))
                .unwrap()
            })
            .collect();
        let signature = build_layout(source.clone(), stamp, header.threshold, &scenes)
            .unwrap()
            .signature;
        write_index(&directory.0, &header, &scenes).unwrap();
        let file = index_path(&directory.0, &source);
        let (stored, reopened) = read_index(&file, &source, stamp, header.threshold).unwrap();
        let visuals = serde_json::to_value(reopened).unwrap();
        assert_eq!(stored.visual_revision, header.visual_revision);
        assert_eq!(
            semantic_layout(&file, Some(&source)).unwrap().signature,
            signature
        );
        assert_eq!(
            visuals[0]["visual"]["intensity"],
            serde_json::json!(0.4_f32)
        );
        assert!(visuals[0]["visual"].get("palette").is_none());
        assert!(visuals[0]["visual"].get("palette_device").is_none());
        assert_eq!(visuals[1]["visual"]["palette"][0][0], "#101010");
        assert_eq!(visuals[2]["visual"]["palette"][0][0], "#b01020");
    }

    #[test]
    fn shot_cache_reads_saved_ranges_and_ignores_inconsistent_data() {
        let dir = std::env::temp_dir().join(format!("amv-shot-cache-{}", uuid::Uuid::new_v4()));
        let fixture = Fixture(dir.join(format!("{}.json", "a".repeat(64))));
        let scenes = [SceneRange {
            start_us: 0,
            end_us: 1_000_000,
            visual_change: Some(2.0),
            visual: None,
        }];
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(&fixture.0, serde_json::to_vec(&scenes).unwrap()).unwrap();
        let saved = read_cached_scenes(&fixture.0);
        std::fs::write(&fixture.0, br#"[{"start_us":3,"end_us":1}]"#).unwrap();
        let bad = read_cached_scenes(&fixture.0);
        drop(fixture);
        let _ = std::fs::remove_dir(dir);
        assert_eq!(saved.unwrap()[0].end_us, scenes[0].end_us);
        assert!(bad.is_none());
    }

    #[test]
    fn visual_change_uses_only_pairs_inside_each_shot() {
        let frames = "frame:0 pts:0\nlavfi.scd.score=0\n\
                      frame:1 pts:40000\nlavfi.scd.score=2\n\
                      frame:2 pts:80000\nlavfi.scd.score=90\n\
                      frame:3 pts:120000\nlavfi.scd.score=6\n";
        let scenes = read_scenes(frames.as_bytes(), 0, 160_000, None, 10, |_| {}).unwrap();
        assert_eq!(scenes.len(), 2);
        assert_eq!(scenes[0].visual_change, Some(2.0));
        assert_eq!(scenes[1].visual_change, Some(6.0));
    }

    #[test]
    #[ignore = "requires the optional OpenCV pack and an authorized local video"]
    fn visual_worker_enriches_a_real_video() {
        let root = PathBuf::from(std::env::var_os("AMV_VISUAL_TEST_ROOT").unwrap());
        let source = PathBuf::from(std::env::var_os("AMV_VISUAL_TEST_FILE").unwrap());
        let time = Instant::now();
        let mut scenes = scan(&source, 10, || Ok(()), |_| {}).unwrap();
        let cuts_time = time.elapsed();
        let bounds: Vec<_> = scenes
            .iter()
            .map(|scene| (scene.start_us, scene.end_us))
            .collect();
        let visual_time = Instant::now();
        let metrics = visual_analysis::analyze(
            &source,
            &root,
            &root,
            &bounds,
            INPUT_OPTIONS,
            &|| Ok(()),
            || {},
        )
        .unwrap()
        .expect("visual pack unavailable");
        let elapsed = visual_time.elapsed();
        let count = metrics.iter().flatten().count();
        assert!(count > 0);
        assert_eq!(metrics.len(), scenes.len());
        for (scene, metrics) in scenes.iter_mut().zip(metrics) {
            scene.visual = metrics;
        }
        let library = root.join("test-library");
        let stamp = SourceStamp::read(&source).unwrap();
        let mut header = IndexHeader {
            source: source.clone(),
            stamp,
            revision: INDEX_REVISION,
            threshold: 10,
            content_threshold: None,
            engine: ShotEngine::FfmpegScdet,
            count: scenes.len(),
            visual_revision: Some(visual_analysis::REVISION),
            identity: None,
        };
        write_index(&library, &header, &scenes).unwrap();
        let index = index_path(&library, &source);
        let (_, restored) = read_index(&index, &source, stamp, 10).unwrap();
        assert_eq!(
            restored
                .iter()
                .filter(|scene| scene.visual.is_some())
                .count(),
            count
        );
        header.visual_revision = Some(visual_analysis::REVISION + 1);
        write_index(&library, &header, &scenes).unwrap();
        let (_, restored) = read_index(&index, &source, stamp, 10).unwrap();
        assert!(restored.iter().all(|scene| scene.visual.is_none()));
        assert_eq!(
            bounds,
            restored
                .iter()
                .map(|s| (s.start_us, s.end_us))
                .collect::<Vec<_>>()
        );
        write_index(
            &library,
            &IndexHeader {
                visual_revision: Some(visual_analysis::REVISION),
                ..header
            },
            &scenes,
        )
        .unwrap();
        std::fs::write(
            root.join("measured-scenes.json"),
            serde_json::to_vec(&scenes).unwrap(),
        )
        .unwrap();
        eprintln!(
            "{} plans, {count} avec mesures; coupes {cuts_time:?}, enrichissement {elapsed:?}",
            scenes.len()
        );
    }

    #[test]
    fn ends_at_video_even_when_mkv_audio_continues() {
        let fixture =
            Fixture(std::env::temp_dir().join(format!("amv-shots-{}.mkv", uuid::Uuid::new_v4())));
        let output = media_command("ffmpeg")
            .unwrap()
            .args([
                "-v",
                "error",
                "-itsoffset",
                "0.48",
                "-f",
                "lavfi",
                "-i",
                "color=black:s=128x72:r=25:d=1",
                "-f",
                "lavfi",
                "-i",
                "anullsrc=r=48000:d=3",
                "-vf",
                "select='not(mod(n,2))+eq(n,3)'",
                "-fps_mode",
                "passthrough",
                "-c:v",
                "mpeg4",
                "-c:a",
                "pcm_s16le",
                "-output_ts_offset",
                "4",
            ])
            .arg(&fixture.0)
            .output()
            .expect("FFmpeg required");
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let scenes = scan(&fixture.0, 10, || Ok(()), |_| {}).unwrap();
        assert_eq!(scenes.len(), 1, "{scenes:?}");
        assert_eq!(scenes[0].start_us, 480_000);
        assert_eq!(scenes[0].end_us, 1_480_000);
    }

    #[test]
    fn rejects_missing_and_non_monotonic_timestamps() {
        for output in [
            "lavfi.scd.score=31",
            "frame:0 pts:NOPTS\nlavfi.scd.score=0",
            "frame:0 pts:12\nlavfi.scd.score=0\nframe:1 pts:11\nlavfi.scd.score=31",
            "frame:0 pts:100\nlavfi.scd.score=0",
        ] {
            assert!(read_scenes(output.as_bytes(), 0, 100, None, 10, |_| {}).is_err());
        }
    }

    #[test]
    fn amv_tools_output_requires_contiguous_cut_ranges_and_matching_final_pts() {
        let timing = || VideoTiming {
            origin: 4_000_000,
            end_us: 1_480_000,
            expected_last: Some(1_440_000),
            pixel_format: Some("nv12"),
        };
        let output = concat!(
            "[\"progress\",1000000]\n",
            "[\"scene\",480000,1000000,null]\n",
            "[\"scene\",1000000,1480000,null]\n",
            "[\"timing\",480000,1440000]\n",
        );
        let scenes = read_amv_tools_cuts(output.as_bytes(), timing(), |_| {}).unwrap();
        assert_eq!((scenes[0].start_us, scenes[1].end_us), (480_000, 1_480_000));
        for damaged in [
            output.replace("1440000", "1420000"),
            output.replace("1000000,1480000", "1000001,1480000"),
            output.replace("[\"timing\",480000,1440000]\n", ""),
        ] {
            assert!(read_amv_tools_cuts(damaged.as_bytes(), timing(), |_| {}).is_err());
        }
    }

    #[test]
    #[ignore = "requires the OpenCV pack and a local authorized video"]
    fn classical_detection_without_search_plus_preserves_cuts() {
        let profile = crate::test_paths::root().unwrap();
        assert!(profile.join("profile-marker.json").is_file());
        let root = profile.join("local-data");
        let cache = profile.join("cache");
        let source = PathBuf::from(std::env::var_os("AMV_VISUAL_TEST_FILE").unwrap());
        let mut cuts = Vec::new();
        for enrich in [true, false] {
            let (scenes, visual) = scan_amv_tools(
                &source,
                &root,
                &cache,
                ShotEngine::AmvTools,
                40,
                enrich,
                &|| Ok(()),
                |_| {},
            )
            .unwrap();
            assert_eq!(visual, enrich);
            assert_eq!(scenes.iter().any(|scene| scene.visual.is_some()), enrich);
            cuts.push(
                scenes
                    .iter()
                    .map(|scene| (scene.start_us, scene.end_us))
                    .collect::<Vec<_>>(),
            );
        }
        assert!(cuts[0].len() > 1);
        assert_eq!(cuts[0], cuts[1]);
        eprintln!(
            "{} plans avec les mêmes limites dans les deux modes",
            cuts[0].len()
        );
    }

    #[test]
    #[ignore = "requires a prepared private profile, with CUDA unless AMV_TEST_CUTS_CPU_ONLY is set"]
    fn hybrid_cpu_and_cuda_preserve_cuts_and_compute_palettes() {
        // The test executable can also qualify an optimized private build.
        // The installed application still ignores AMV_TEST_ROOT in release.
        let profile = PathBuf::from(std::env::var_os("AMV_TEST_ROOT").unwrap());
        assert!(profile.join("profile-marker.json").is_file());
        let root = profile.join("local-data");
        let source = PathBuf::from(std::env::var_os("AMV_VISUAL_TEST_FILE").unwrap());
        assert!(source.is_file());
        let cache = profile.join("cache");
        let cpu_only = std::env::var_os("AMV_TEST_CUTS_CPU_ONLY").is_some();
        let mut results = Vec::new();
        for (engine, device) in [
            (ShotEngine::AmvToolsHybrid, "cpu"),
            (ShotEngine::AmvToolsHybridNvdec, "cuda"),
        ] {
            if cpu_only && device == "cuda" {
                break;
            }
            let started = Instant::now();
            let (scenes, visual) =
                scan_amv_tools(&source, &root, &cache, engine, 40, true, &|| Ok(()), |_| {})
                    .unwrap();
            let time = started.elapsed();
            assert!(visual);
            let metrics: Vec<_> = scenes
                .iter()
                .filter_map(|scene| scene.visual.as_ref())
                .map(|visual| serde_json::to_value(visual).unwrap())
                .filter(|visual| visual.get("palette").is_some())
                .collect();
            assert!(!metrics.is_empty());
            assert!(
                metrics
                    .iter()
                    .all(|visual| visual["palette_device"] == device)
            );
            eprintln!(
                "{device}: {} plans, {} palettes, {time:?}",
                scenes.len(),
                metrics.len()
            );
            results.push((
                scenes
                    .iter()
                    .map(|scene| (scene.start_us, scene.end_us))
                    .collect::<Vec<_>>(),
                metrics
                    .into_iter()
                    .map(|visual| visual["palette"].clone())
                    .collect::<Vec<_>>(),
            ));
        }
        if let [cpu, cuda] = results.as_slice() {
            assert_eq!(cpu.0, cuda.0);
            assert_eq!(cpu.1, cuda.1);
        }
    }

    #[test]
    #[ignore = "requires a local profile containing authorized indexed media and WD Tagger results"]
    fn benchmark_catalog_wd_counts() {
        use crate::wd_tagger;
        let root = PathBuf::from(std::env::var_os("AMV_DERUSH_MODELS").unwrap());
        let scene_dir = root.join("scene-library");
        let model_dir = root.join("semantic-index");
        let variant = wd_tagger::selected(&root).expect("Select a WD Tagger model");
        let layouts: Vec<_> = index_files(&scene_dir)
            .unwrap()
            .into_iter()
            .filter_map(|(path, _)| semantic_layout(&path, None))
            .collect();
        assert!(!layouts.is_empty());
        let mut reference = Vec::new();
        for iteration in 0..5 {
            let started = Instant::now();
            let counts: Vec<_> = layouts
                .iter()
                .map(|layout| {
                    if std::env::var_os("AMV_WD_UNCACHED").is_some() {
                        wd_tagger::read(&model_dir, layout, variant)
                            .map_or(0, |rows| rows.iter().flatten().count())
                    } else {
                        wd_tagger::count(&model_dir, layout, variant)
                    }
                })
                .collect();
            let elapsed = started.elapsed();
            let total = counts.iter().sum::<usize>();
            assert!(total > 0);
            if iteration == 0 {
                reference = counts;
            } else {
                assert_eq!(counts, reference);
            }
            eprintln!(
                "Catalogue WD · {} vidéos · {total} résultats · {elapsed:?}",
                layouts.len()
            );
        }
    }

    #[test]
    #[ignore = "requires installed analysis packs and a folder of authorized videos"]
    fn benchmark_derush_models() {
        use crate::{analysis_worker, semantic_model::Scratch, semantic_search, wd_tagger};

        let env_path = |key| PathBuf::from(std::env::var_os(key).unwrap());
        let root = env_path("AMV_DERUSH_MODELS");
        let directory = env_path("AMV_DERUSH_MEDIA");
        let cached_cuts = std::env::var_os("AMV_DERUSH_CUT_CACHE").map(PathBuf::from);
        let window_size = std::env::var("AMV_DERUSH_WINDOW")
            .ok()
            .map(|value| value.parse::<usize>().unwrap());
        let limit: usize = std::env::var("AMV_DERUSH_LIMIT")
            .unwrap_or_else(|_| "12".into())
            .parse()
            .unwrap();
        let variant = wd_tagger::selected(&root).expect("Select a WD Tagger model");
        let scratch = Scratch::new(&std::env::temp_dir()).unwrap();
        let progress = Channel::new(|_| Ok(()));
        let check = || Ok(());
        let mut clips: Vec<_> = std::fs::read_dir(directory)
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .filter(|path| {
                path.extension().is_some_and(|ext| {
                    ext.eq_ignore_ascii_case("mp4") || ext.eq_ignore_ascii_case("mkv")
                })
            })
            .collect();
        clips.sort();
        assert!(clips.len() >= limit && limit > 0);
        // Spread the sample through the folder while preserving the same order across both runs.
        let clips: Vec<_> = (0..limit)
            .map(|i| &clips[i * clips.len() / limit])
            .collect();
        let mut reference = Vec::new();
        let grouped_only = std::env::var_os("AMV_DERUSH_ONLY_GROUPED").is_some();
        for grouped in [false, true]
            .into_iter()
            .filter(|grouped| *grouped || !grouped_only)
        {
            analysis_worker::CUTS.retire();
            analysis_worker::TAGGER.retire();
            analysis_worker::SEMANTIC.retire();
            let library = scratch.0.join(format!("index-{grouped}"));
            let started = Instant::now();
            let mut timings = [Duration::ZERO; 3];
            let mut shared = semantic_search::SharedFrames::default();
            let cpu_only = std::env::var_os("AMV_DERUSH_CPU_ONLY").is_some();
            let share = std::env::var_os("AMV_DERUSH_LEGACY").is_none();
            let mut measure = |stage: usize, layout: &mut SemanticLayout, source: &Path| {
                let tick = Instant::now();
                let result = (|| -> Result<Vec<u8>, String> {
                    let bytes = match stage {
                        0 => {
                            if let Some(directory) = &cached_cuts {
                                let source =
                                    source.canonicalize().map_err(|error| error.to_string())?;
                                *layout =
                                    semantic_layout(&index_path(directory, &source), Some(&source))
                                        .ok_or("Index de coupes de référence absent")?;
                                layout.prefer_nvdec &= !cpu_only;
                                if let Some(size) = window_size {
                                    let length = layout.scenes.len();
                                    assert!(size > 0 && length >= size * 3);
                                    layout.scenes = [0, (length - size) / 2, length - size]
                                        .into_iter()
                                        .flat_map(|start| {
                                            layout.scenes[start..start + size].to_vec()
                                        })
                                        .collect();
                                    layout.signature.push_str(&format!("-benchmark-{size}"));
                                }
                                eprintln!(
                                    "benchmark · {} · {} plans du cache de coupes",
                                    source.file_name().unwrap().to_string_lossy(),
                                    layout.scenes.len()
                                );
                                return Ok(serde_json::to_vec(&layout.scenes).unwrap());
                            }
                            let (scenes, visual) = scan_amv_tools(
                                source,
                                &root,
                                &scratch.0,
                                ShotEngine::AmvToolsHybridNvdec,
                                24,
                                true,
                                &check,
                                |_| {},
                            )?;
                            assert!(visual);
                            *layout = build_layout(
                                source.to_path_buf(),
                                SourceStamp::read(source).unwrap(),
                                24,
                                &scenes,
                            )
                            .unwrap();
                            layout.prefer_nvdec = !cpu_only;
                            eprintln!(
                                "benchmark · {} · {} plans",
                                source.file_name().unwrap().to_string_lossy(),
                                layout.scenes.len()
                            );
                            serde_json::to_vec(&scenes).unwrap()
                        }
                        1 => {
                            let (rows, cached) = wd_tagger::analyze(
                                &root,
                                &scratch.0,
                                &library,
                                layout,
                                variant,
                                &check,
                                &progress,
                                share.then_some(&mut shared),
                                None,
                            )?;
                            assert!(!cached);
                            wd_tagger::publish(&library, layout, variant, &rows)?;
                            if rows.iter().any(Option::is_none) {
                                return Err("Index WD Tagger incomplet".into());
                            }
                            serde_json::to_vec(&rows).unwrap()
                        }
                        _ => {
                            let (rows, cached) = semantic_search::index(
                                &root,
                                &scratch.0,
                                &library,
                                layout,
                                &check,
                                progress.clone(),
                                share.then_some(&mut shared),
                                None,
                            )?;
                            assert!(!cached);
                            semantic_search::publish(&library, layout, &rows)?;
                            if rows.iter().any(Vec::is_empty) {
                                return Err("Index SigLIP 2 incomplet".into());
                            }
                            serde_json::to_vec(&rows).unwrap()
                        }
                    };
                    Ok(bytes)
                })();
                timings[stage] += tick.elapsed();
                result
            };
            let mut layouts: Vec<_> = clips
                .iter()
                .map(|source| SemanticLayout {
                    source: (*source).clone(),
                    signature: String::new(),
                    scenes: Vec::new(),
                    prefer_nvdec: false,
                })
                .collect();
            let mut output = vec![vec![vec![]; 3]; limit];
            let order: Vec<_> = if grouped {
                (0..3)
                    .flat_map(|stage| (0..limit).map(move |video| (video, stage)))
                    .collect()
            } else {
                (0..limit)
                    .flat_map(|video| (0..3).map(move |stage| (video, stage)))
                    .collect()
            };
            let mut failed = std::collections::BTreeSet::new();
            for (video, stage) in order {
                if stage != 0 && layouts[video].scenes.is_empty() {
                    continue;
                }
                match measure(stage, &mut layouts[video], clips[video]) {
                    Ok(bytes) => output[video][stage] = bytes,
                    Err(error) => {
                        failed.insert(video);
                        eprintln!(
                            "benchmark · erreur · {} · étape {stage} · {error}",
                            clips[video].display()
                        );
                    }
                }
            }
            eprintln!(
                "benchmark · grouped={grouped} · {limit} vidéos · total {:?} · plans et Search+ {:?} · WD {:?} · SigLIP {:?}",
                started.elapsed(),
                timings[0],
                timings[1],
                timings[2]
            );
            assert!(
                failed.is_empty(),
                "{} vidéos en erreur sur {limit}",
                failed.len()
            );
            for (video, stages) in output.iter().enumerate() {
                for (stage, bytes) in stages.iter().enumerate() {
                    eprintln!(
                        "benchmark · vidéo {video} · étape {stage} · SHA-256 {:x}",
                        Sha256::digest(bytes)
                    );
                }
            }
            if grouped {
                for (video, (actual, expected)) in output.iter().zip(&reference).enumerate() {
                    for (stage, (actual, expected)) in actual.iter().zip(expected).enumerate() {
                        assert!(
                            actual == expected,
                            "Different result for video {video}, stage {stage}"
                        );
                    }
                }
                let started = Instant::now();
                for layout in &layouts {
                    assert!(
                        wd_tagger::analyze(
                            &root, &scratch.0, &library, layout, variant, &check, &progress, None,
                            None,
                        )
                        .unwrap()
                        .1
                    );
                    assert!(
                        semantic_search::index(
                            &root,
                            &scratch.0,
                            &library,
                            layout,
                            &check,
                            progress.clone(),
                            None,
                            None,
                        )
                        .unwrap()
                        .1
                    );
                }
                eprintln!(
                    "benchmark · cache WD et SigLIP · {limit} vidéos · {:?}",
                    started.elapsed()
                );
            } else {
                reference = output;
            }
        }
        analysis_worker::CUTS.retire();
        analysis_worker::TAGGER.retire();
        analysis_worker::SEMANTIC.retire();
    }

    #[test]
    #[ignore = "requires an isolated profile with the verified CUDA, OpenCV, TransNetV2 and SigLIP 2 packs"]
    fn benchmark_short_analysis_pipeline() {
        use crate::{analysis_worker, semantic_model::Scratch, semantic_search};

        let profile = crate::test_paths::root().unwrap();
        assert!(profile.join("profile-marker.json").is_file());
        let root = profile.join("local-data");
        let media = profile.join("media");
        let cache = Scratch::new(&profile.join("cache")).unwrap();
        let long = std::env::var_os("AMV_SHORT_BENCH_LONG").map(PathBuf::from);
        let clips: Vec<_> = if let Some(source) = long {
            assert!(source.is_absolute() && source.is_file());
            vec![source]
        } else {
            (0..223)
                .map(|index| {
                    let path = cache.0.join(format!("clip-{index:03}.mp4"));
                    std::fs::copy(media.join(format!("short-{}.mp4", index % 7 + 1)), &path)
                        .unwrap();
                    path
                })
                .collect()
        };
        let cold_count = std::env::var("AMV_SHORT_BENCH_COLD")
            .ok()
            .and_then(|value| value.parse::<usize>().ok())
            .unwrap_or(10.min(clips.len()));
        let warm_count = std::env::var("AMV_SHORT_BENCH_WARM")
            .ok()
            .and_then(|value| value.parse::<usize>().ok())
            .unwrap_or(clips.len());
        assert!(cold_count <= warm_count && warm_count <= clips.len());
        let engine = ShotEngine::AmvToolsHybridNvdec;
        let progress = Channel::new(|_| Ok(()));
        let mut reference = Vec::new();
        for (mode, limit) in [("redémarrages", cold_count), ("persistants", warm_count)] {
            let cuts_dir = cache.0.join(mode).join("cuts");
            let semantic_dir = cache.0.join(mode).join("semantic");
            let mut cuts_time = Duration::ZERO;
            let mut semantics_time = Duration::ZERO;
            let mut publish_time = Duration::ZERO;
            let started = Instant::now();
            analysis_worker::CUTS.retire();
            analysis_worker::SEMANTIC.retire();
            for (index, source) in clips.iter().take(limit).enumerate() {
                if mode == "redémarrages" {
                    analysis_worker::CUTS.retire();
                    analysis_worker::SEMANTIC.retire();
                }
                let tick = Instant::now();
                let (scenes, visual) = scan_amv_tools(
                    source,
                    &root,
                    &cache.0,
                    engine,
                    40,
                    true,
                    &|| Ok(()),
                    |_| {},
                )
                .unwrap();
                cuts_time += tick.elapsed();
                assert!(visual && !scenes.is_empty());
                let tick = Instant::now();
                let scene_bytes = serde_json::to_vec(&scenes).unwrap();
                write_index(
                    &cuts_dir,
                    &IndexHeader {
                        source: source.clone(),
                        stamp: SourceStamp::read(source).unwrap(),
                        revision: INDEX_REVISION,
                        threshold: 40,
                        content_threshold: None,
                        engine,
                        count: scenes.len(),
                        visual_revision: Some(visual_analysis::REVISION),
                        identity: None,
                    },
                    &scenes,
                )
                .unwrap();
                let layout = semantic_layout(&index_path(&cuts_dir, source), Some(source)).unwrap();
                publish_time += tick.elapsed();
                let tick = Instant::now();
                let (vectors, cached) = semantic_search::index(
                    &root,
                    &cache.0,
                    &semantic_dir,
                    &layout,
                    &|| Ok(()),
                    progress.clone(),
                    None,
                    None,
                )
                .unwrap();
                assert!(!cached);
                semantics_time += tick.elapsed();
                let tick = Instant::now();
                semantic_search::publish(&semantic_dir, &layout, &vectors).unwrap();
                publish_time += tick.elapsed();
                assert!(vectors.iter().all(|frames| !frames.is_empty()));
                if mode == "redémarrages" {
                    reference.push((scene_bytes, vectors));
                } else if let Some((expected_scenes, expected_vectors)) = reference.get(index) {
                    assert_eq!(&scene_bytes, expected_scenes);
                    assert_eq!(vectors.len(), expected_vectors.len());
                    for (actual, expected) in vectors.iter().zip(expected_vectors) {
                        assert_eq!(actual.len(), expected.len());
                        for (actual, expected) in actual.iter().zip(expected) {
                            let cosine: f32 = actual.iter().zip(expected).map(|(a, b)| a * b).sum();
                            assert!(cosine > 0.99999);
                        }
                    }
                }
                let count = index + 1;
                if [1, 10, 100, limit].contains(&count) {
                    eprintln!(
                        "{mode} · {count} vidéos · total {:.3} s · coupes et Search+ {:.3} s · SigLIP {:.3} s · index {:.3} s",
                        started.elapsed().as_secs_f64(),
                        cuts_time.as_secs_f64(),
                        semantics_time.as_secs_f64(),
                        publish_time.as_secs_f64()
                    );
                }
            }
        }
        analysis_worker::CUTS.retire();
        analysis_worker::SEMANTIC.retire();
    }

    #[test]
    #[ignore = "requires the isolated CUDA analysis benchmark profile"]
    fn benchmark_search_plus_cost_on_short_clips() {
        let profile = crate::test_paths::root().unwrap();
        assert!(profile.join("profile-marker.json").is_file());
        let root = profile.join("local-data");
        let cache = profile.join("cache");
        let clips: Vec<_> = (1..=7)
            .map(|index| profile.join("media").join(format!("short-{index}.mp4")))
            .collect();
        let scan = |source: &Path, enrich| {
            scan_amv_tools(
                source,
                &root,
                &cache,
                ShotEngine::AmvToolsHybridNvdec,
                40,
                enrich,
                &|| Ok(()),
                |_| {},
            )
            .unwrap()
        };
        scan(&clips[0], true);
        for enrich in [false, true, true, false] {
            let started = Instant::now();
            for clip in &clips {
                let (scenes, visual) = scan(clip, enrich);
                assert!(!scenes.is_empty());
                assert_eq!(visual, enrich);
            }
            eprintln!(
                "Search+ {enrich} · 7 clips · {:.3} s",
                started.elapsed().as_secs_f64()
            );
        }
        crate::analysis_worker::CUTS.retire();
    }

    #[test]
    #[ignore = "exercises a batch of 200 short clips in a prepared test profile"]
    fn classical_batch_of_short_videos() {
        let profile = crate::test_paths::root().unwrap();
        assert!(profile.join("profile-marker.json").is_file());
        let root = profile.join("local-data");
        let cache = profile.join("cache");
        let sandbox = visual_analysis::scratch(&cache).unwrap();
        let files: Vec<_> = (0..200)
            .map(|index| {
                let source = profile
                    .join("media")
                    .join(format!("plan-{}.mp4", index % 3));
                let clip = sandbox.0.join(format!("clip-{index}.mp4"));
                std::fs::copy(source, &clip).unwrap();
                clip
            })
            .collect();
        let started = Instant::now();
        for source in files {
            let (scenes, visual) = scan_amv_tools(
                &source,
                &root,
                &cache,
                ShotEngine::AmvTools,
                40,
                true,
                &|| Ok(()),
                |_| {},
            )
            .unwrap();
            assert!(visual && scenes.len() == 1);
            assert_eq!((scenes[0].start_us, scenes[0].end_us), (0, 1_000_000));
        }
        eprintln!("200 sources traitées en {:?}", started.elapsed());
    }

    #[test]
    fn detects_cuts_at_source_timestamps_with_vfr_and_fractional_fps() {
        let path = std::env::temp_dir().join(format!("amv-shots-{}.mp4", uuid::Uuid::new_v4()));
        let fixture = Fixture(path);
        let output = media_command("ffmpeg").unwrap()
            .args(["-v", "error", "-f", "lavfi", "-i",
                "color=black:s=128x72:r=24000/1001:d=1[a];color=white:s=128x72:r=24000/1001:d=1[b];color=black:s=128x72:r=24000/1001:d=1[c];[a][b][c]concat=n=3:v=1:a=0,select='not(mod(n,2))+eq(n,25)'",
                "-fps_mode", "passthrough", "-c:v", "mpeg4", "-output_ts_offset", "10"])
            .arg(&fixture.0).output().expect("FFmpeg required");
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );

        let started = Instant::now();
        let scenes = scan(&fixture.0, 10, || Ok(()), |_| {}).unwrap();
        eprintln!("Dérushage sur source VFR de 3 s : {:?}", started.elapsed());
        assert_eq!(scenes.len(), 3, "{scenes:?}");
        for (scene, expected) in scenes.iter().zip([0_i64, 1_001_000, 2_002_000]) {
            assert!((scene.start_us - expected).abs() <= 1, "{scenes:?}");
        }
        assert_eq!(scenes[0].end_us, scenes[1].start_us);
        assert_eq!(scenes[1].end_us, scenes[2].start_us);
        assert_eq!(scan(&fixture.0, 100, || Ok(()), |_| {}).unwrap().len(), 1);
        assert!((scenes[2].end_us - 2_961_292).abs() <= 1, "{scenes:?}");
        assert_eq!(
            scan(&fixture.0, 10, || Err(CANCELLED.into()), |_| {}).unwrap_err(),
            CANCELLED
        );
    }

    #[test]
    fn catalogue_sources_are_opened_only_after_consent() {
        let source = PathBuf::from("fictional.mp4");
        let confirmed = std::cell::Cell::new(false);
        let rejected = approve_catalogue_sources(
            vec![source.clone()],
            |paths| {
                assert_eq!(paths, std::slice::from_ref(&source));
                Ok(false)
            },
            |_| panic!("A declined path must not be resolved or opened"),
        )
        .unwrap();
        assert!(rejected.is_none());

        let approved = approve_catalogue_sources(
            vec![source.clone()],
            |_| {
                confirmed.set(true);
                Ok(true)
            },
            |path| {
                assert!(confirmed.get());
                assert_eq!(path, source);
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(approved, Some(vec![source]));
    }
}

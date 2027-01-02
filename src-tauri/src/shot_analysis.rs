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

#[path = "shot_review.rs"]
mod shot_review;
use shot_review::{Review, Tracker};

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
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    cpu_decode: bool,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    review: Option<Review>,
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
    // Kept outside the array of shots. Old catalogues have no review data.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    review: Option<Review>,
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
    crate::store_path::dir(app, "local-data").map(|dir| dir.join("scene-library"))
}

fn index_path(dir: &Path, source: &Path) -> PathBuf {
    let hash = Sha256::digest(source.as_os_str().as_encoded_bytes());
    dir.join(format!("{hash:x}.amvindex"))
}

pub(crate) fn review_bounds(
    app: &tauri::AppHandle,
    session_id: &str,
    source: &Path,
    start_us: i64,
    end_us: i64,
) -> Result<(i64, i64, String), String> {
    let denied = "mediaPreviewDenied";
    // Dérushage grants are independent of the media approved for a saved
    // project. A project session must never stand in for the catalogue.
    if crate::require_media_reference(app, session_id, source.to_str().ok_or(denied)?)?.is_some() {
        return Err(denied.into());
    }
    let path = crate::canonical_video_preview_path(source)?;
    if path != source || !crate::media_is_authorized(app, &path, session_id) {
        return Err(denied.into());
    }
    let dir = library_dir(app)?;
    let mutation = app.state::<crate::semantic_search::LibraryMutation>();
    let _guard = mutation.0.lock().map_err(|e| e.to_string())?;
    if retired_sources(&dir)?.contains(&path) {
        return Err(denied.into());
    }
    let stamp = SourceStamp::read(&path).map_err(|_| denied)?;
    let (header, scenes) = read_current_index(&index_path(&dir, &path), &path, stamp)
        .filter(|(h, _)| h.identity == crate::media_server::file_identity(&path))
        .ok_or(denied)?;
    let first = scenes.first().ok_or(denied)?.start_us;
    let last = scenes.last().ok_or(denied)?.end_us;
    let review = header
        .review
        .filter(|r| r.valid(first, last) && r.contains(start_us, end_us))
        .ok_or(denied)?;
    Ok((first, last, review.id))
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
        // Restore only the cached data. The video may not be authorized yet.
        if let Some(scenes) = read_index_scenes(reader, &header) {
            let _ = store_index(dir, &header, &scenes, crate::publish_new_temp_file);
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

#[derive(Clone)]
pub(crate) struct SemanticLayout {
    pub(crate) source: PathBuf,
    pub(crate) signature: String,
    pub(crate) scenes: Vec<SemanticScene>,
    pub(crate) prefer_nvdec: bool,
}

fn semantic_layout(file: &Path, source: Option<&Path>) -> Option<SemanticLayout> {
    filtered_semantic_layout(file, |path| source.is_none_or(|expected| path == expected))
}

fn filtered_semantic_layout(
    file: &Path,
    accept: impl FnOnce(&Path) -> bool,
) -> Option<SemanticLayout> {
    let mut reader = BufReader::new(std::fs::File::open(file).ok()?);
    let header = read_index_header(&mut reader)?;
    // Never resolve a media path or decode its scenes before checking scope.
    if header.revision != INDEX_REVISION
        || !accept(&header.source)
        || index_path(file.parent()?, &header.source) != file
    {
        return None;
    }
    let local = crate::canonical_local_media_path(&header.source).ok()?;
    let stamp = SourceStamp::read(&local).ok()?;
    if header.stamp != stamp
        || header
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

pub(crate) struct SearchCatalog {
    dir: PathBuf,
    retired: BTreeSet<PathBuf>,
}

impl SearchCatalog {
    pub(crate) fn open(app: &tauri::AppHandle) -> Result<Self, String> {
        Self::read(library_dir(app)?)
    }

    pub(crate) fn read(dir: PathBuf) -> Result<Self, String> {
        let retired = retired_sources(&dir)?;
        Ok(Self { dir, retired })
    }

    pub(crate) fn is_current(&self) -> Result<bool, String> {
        Ok(self.retired == retired_sources(&self.dir)?)
    }

    pub(crate) fn reference(&self, source: &Path) -> Result<SemanticLayout, String> {
        if self.retired.contains(source) {
            return Err("mediaPreviewDenied".into());
        }
        semantic_layout(&index_path(&self.dir, source), Some(source))
            .ok_or_else(|| "missingIndex".into())
    }

    pub(crate) fn semantic_sources(
        &self,
        sources: Option<&std::collections::HashSet<String>>,
        source_query: &str,
        authorized: impl Fn(&str) -> bool,
        check: &impl Fn() -> Result<(), String>,
    ) -> Result<impl Iterator<Item = Result<SemanticLayout, String>>, String> {
        // Keep the catalogue's size and file-type checks. A targeted search
        // needs no file handles at all for unselected sources.
        let mut files = index_files(&self.dir).map_err(|e| e.to_string())?;
        if let Some(selected) = sources.filter(|selected| selected.len() < files.len()) {
            let paths: BTreeSet<_> = selected
                .iter()
                .map(|path| index_path(&self.dir, Path::new(path)))
                .collect();
            files.retain(|(file, _)| paths.contains(file));
        }
        Ok(files.into_iter().filter_map(move |(file, _)| {
            if let Err(error) = check() {
                return Some(Err(error));
            }
            filtered_semantic_layout(&file, |path| {
                let Some(source) = path.to_str() else {
                    return false;
                };
                !self.retired.contains(path)
                    && sources.is_none_or(|selected| selected.contains(source))
                    && (source_query.is_empty() || source.to_lowercase().contains(source_query))
                    && authorized(source)
            })
            .map(Ok)
        }))
    }
}

fn write_index(dir: &Path, header: &IndexHeader, scenes: &[SceneRange]) -> Result<(), String> {
    store_index(dir, header, scenes, crate::publish_thumbnail_temp_file)
}

fn store_index(
    dir: &Path,
    header: &IndexHeader,
    scenes: &[SceneRange],
    publish: fn(&Path, &Path) -> io::Result<()>,
) -> Result<(), String> {
    let path = index_path(dir, &header.source);
    let payload = serde_json::to_vec(scenes).map_err(|e| e.to_string())?;
    if payload.len() > MAX_CACHE_BYTES {
        return Err("Cette source dépasse la taille d’index autorisée.".into());
    }
    let mut bytes = serde_json::to_vec(header).map_err(|e| e.to_string())?;
    if bytes.len() >= 64 * 1024 {
        return Err("Cette source dépasse la taille d’index autorisée.".into());
    }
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
    let published = written.and_then(|_| publish(&temp, &path));
    if published.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    published.map_err(|e| format!("Impossible de publier l’index vidéo : {e}"))
}

// A ready index describes cached analysis. Only active, authorized entries
// may probe the original. Playback and analysis also revalidate on use.
fn catalogue_stamp(header: &IndexHeader, inspect_media: bool) -> io::Result<Option<SourceStamp>> {
    if !inspect_media {
        return Ok(Some(header.stamp));
    }
    let path = crate::canonical_local_media_path(&header.source)?;
    if path != header.source {
        return Ok(None);
    }
    let stamp = SourceStamp::read(&path)?;
    Ok((stamp == header.stamp
        && header
            .identity
            .is_none_or(|id| crate::media_server::file_identity(&path) == Some(id)))
    .then_some(stamp))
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
        let root = crate::store_path::dir(&app, "local-data")?;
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
                let retired = retired.contains(&header.source);
                let stamp = catalogue_stamp(&header, authorized && !retired);
                let layout = stamp
                    .as_ref()
                    .ok()
                    .copied()
                    .flatten()
                    .filter(|_| header.revision == INDEX_REVISION)
                    .and_then(|stamp| {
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
                    retired,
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

#[derive(Debug, PartialEq)]
struct CheckedSources {
    approved: Vec<PathBuf>,
    unavailable: Vec<PathBuf>,
}

fn approve_catalogue_sources(
    pending: Vec<PathBuf>,
    confirm: impl FnOnce(&[PathBuf]) -> Result<bool, String>,
    validate: impl Fn(&Path) -> Result<(), String>,
) -> Result<Option<CheckedSources>, String> {
    if !pending.is_empty() && !confirm(&pending)? {
        return Ok(None);
    }
    // Catalogue membership can be established from the local index alone.
    // Resolving or opening a media path may contact a network filesystem.
    let mut checked = CheckedSources {
        approved: Vec::new(),
        unavailable: Vec::new(),
    };
    for source in pending {
        if validate(&source).is_ok() {
            checked.approved.push(source);
        } else {
            checked.unavailable.push(source);
        }
    }
    Ok(Some(checked))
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

#[derive(Serialize)]
#[serde(untagged)]
pub(crate) enum CatalogueApproval {
    Complete(bool),
    Partial { unavailable: Vec<PathBuf> },
}

#[tauri::command]
pub(crate) async fn authorize_derush_sources(
    window: tauri::WebviewWindow,
    session_id: String,
    sources: Vec<String>,
    locale: String,
    project_session_id: Option<String>,
) -> Result<CatalogueApproval, String> {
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
        let Some(checked) = approve_catalogue_sources(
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
            return Ok(CatalogueApproval::Complete(false));
        };
        if !checked.approved.is_empty() {
            app.state::<crate::ProjectSessions>()
                .sessions
                .lock()
                .map_err(|error| error.to_string())?
                .get_mut(&session_id)
                .ok_or("mediaPreviewDenied")?
                .media_paths
                .extend(checked.approved);
        }
        Ok(if checked.unavailable.is_empty() {
            CatalogueApproval::Complete(true)
        } else {
            CatalogueApproval::Partial {
                unavailable: checked.unavailable,
            }
        })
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
    let mut retired = retired_sources(scene_dir)?;
    let returning = match std::fs::symlink_metadata(&new_file) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => false,
        Err(error) => return Err(error.to_string()),
        Ok(_)
            if source != replacement
                && retired.contains(replacement)
                && crate::owned_storage::file_size(&new_file).is_some() =>
        {
            true
        }
        Ok(_) => return Err("derushDestinationIndexed".into()),
    };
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
    // A round trip can reactivate the original index. Never replace a different
    // edit, a still-active source or an index whose identity can't be verified.
    if returning
        && !read_current_index(&new_file, replacement, stamp).is_some_and(|(old, cuts)| {
            old.identity == identity
                && old.engine == header.engine
                && old.threshold == header.threshold
                && old.content_threshold == header.content_threshold
                && old.visual_revision == header.visual_revision
                && old.review.is_some() == header.review.is_some()
                && same_cut_ranges(&cuts, &scenes)
        })
    {
        return Err("derushDestinationIndexed".into());
    }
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
                Ok(()) => crate::semantic_search::invalidate_count(&new),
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
    if !returning {
        header.source = replacement.to_path_buf();
        write_index(scene_dir, &header, &scenes)?;
    }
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
    let semantic = crate::store_path::dir(&app, "local-data")?.join("semantic-index");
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
    let semantic_dir = crate::store_path::dir(&app, "local-data")?.join("semantic-index");
    let cache = crate::store_path::dir(&app, "cache")?;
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
        let count = planned.len();
        let description = match (french, count) {
            (true, 1) => "Mettre à la corbeille les analyses et les miniatures de cette vidéo ? La vidéo et vos projets resteront intacts.".to_owned(),
            (true, _) => format!("Mettre à la corbeille les analyses et les miniatures de ces {count} vidéos ? Les vidéos et vos projets resteront intacts."),
            (false, 1) => "Move this video's analysis results and thumbnails to the trash? Your video and projects will stay intact.".to_owned(),
            (false, _) => format!("Move analysis results and thumbnails for these {count} videos to the trash? Your videos and projects will stay intact."),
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
        if let Ok(active) = self.0.lock()
            && let Some(job) = active.as_ref()
        {
            job.cancelled.store(true, Ordering::Relaxed);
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
    review_only: Option<bool>,
    narrative: Option<bool>,
    auto_decode: Option<bool>,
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
        let review_only = review_only.unwrap_or(false);
        if review_only && (!existing_cuts || force || library_only || enrich) {
            return Err("mediaPreviewDenied".into());
        }
        if force && library_only {
            return Err("La restauration ne modifie pas les index.".into());
        }
        let cache = (!force && requested_engine == ShotEngine::FfmpegScdet).then(|| {
            let dir = crate::store_path::dir(&app, "cache").ok()?;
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
        let (mut visual_revision, mut scenes, cached, mut review) = match stored {
            Some((header, scenes)) => (header.visual_revision, scenes, true, header.review),
            None => match engine {
                ShotEngine::FfmpegScdet => match cache.as_deref().and_then(read_cached_scenes) {
                    Some(scenes) => (None, scenes, true, None),
                    None => {
                        let (scenes, evidence) = scan_review(&path, threshold, &check, |progress| {
                            let _ = channel.send(progress);
                        }, true)?;
                        (None, scenes, false, evidence)
                    }
                },
                _ => {
                    let root = crate::store_path::dir(&app, "local-data")?;
                    let cache = crate::store_path::dir(&app, "cache")?;
                    let options = CutDetection { engine, threshold, enrich };
                    let (scenes, visual, evidence) = scan_amv_tools_review(&path, &root, &cache, options, auto_decode == Some(true), &check, |progress| {
                        let _ = channel.send(progress);
                    })?;
                    (visual.then_some(visual_analysis::REVISION), scenes, false, Some(evidence))
                }
            },
        };
        if review_only {
            if retired_sources(&library)?.contains(&path) {
                return Err("mediaPreviewDenied".into());
            }
            // Legacy indexes retain their exact original detector, bounds, tags and signatures.
            let (_, evidence) = scan_review(&path, threshold, &check, |progress| {
                let _ = channel.send(progress);
            }, false)?;
            review = evidence;
        }
        review = review.filter(|r| r.valid(scenes[0].start_us, scenes.last().unwrap().end_us));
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
            if review_only && (retired_sources(&library)?.contains(&path)
                || !crate::media_is_authorized(&app, &path, &session_id)) {
                return Err("mediaPreviewDenied".into());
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
                    review: review.clone(),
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
            let root = crate::store_path::dir(&app, "local-data")?;
            let cache = crate::store_path::dir(&app, "cache")?;
            let metrics = visual_analysis::analyze(&path, &root, &cache, &bounds, INPUT_OPTIONS, &check, || {
                let _ = on_progress.send(ShotProgress { analyzed_us: 0, end_us: 0, visual: true, metadata: false, cpu_fallback: false, cpu_decode: false });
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
        if stamp().map_err(|e| e.to_string())? != before
            || crate::media_server::file_identity(&path) != identity {
            return Err("La vidéo a changé pendant l’analyse.".into());
        }
        check()?;
        if !durable || enriched || save_identity || review_only {
            publish(&scenes, visual_revision)?;
        }
        let root = crate::store_path::dir(&app, "local-data")?;
        let semantic_dir = root.join("semantic-index");
        let variant = crate::wd_tagger::selected(&root)
            .filter(|&variant| crate::wd_tagger::has_index(&semantic_dir, &path, variant));
        let semantic = crate::semantic_search::source_cache_path(&semantic_dir, &path).is_file();
        let layout = (variant.is_some() || semantic)
            .then(|| build_layout(path.clone(), before, content_threshold.unwrap_or(threshold), &scenes)).flatten();
        let tags = variant.and_then(|variant| {
            crate::wd_tagger::read(&semantic_dir, layout.as_ref()?, variant)
        });
        let (semantic_count, adjacent) = layout.as_ref().filter(|_| semantic)
            .map(|layout| crate::semantic_search::semantic_summary(&semantic_dir, layout, narrative == Some(true)))
            .unwrap_or_default();
        check()?;
        if let Some(last) = scenes.last() {
            let _ = on_progress.send(ShotProgress {
                analyzed_us: last.end_us,
                end_us: last.end_us,
                visual: false,
                metadata: false,
                cpu_fallback: false,
                cpu_decode: false,
            });
        }
        let mut tags = tags.into_iter().flatten();
        let mut adjacent = adjacent.into_iter().flatten();
        Ok(ShotAnalysis {
            schema_version: 2,
            engine,
            source,
            cached,
            visual_warning,
            semantic_count,
            visual_ready: visual_revision == Some(visual_analysis::REVISION),
            review,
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
    short_h264: bool,
}

fn probe_timing(
    path: &Path,
    check: &impl Fn() -> Result<(), String>,
) -> Result<VideoTiming, String> {
    let stamp = crate::semantic_search::probe_stamp(path);
    let mut probe = media_command("ffprobe")?;
    probe
        .args(["-v", "error"])
        .args(INPUT_OPTIONS)
        .args([
            "-select_streams",
            "V:0",
            "-show_entries",
            "stream=start_time,duration,pix_fmt,nb_frames,codec_name,width,height,field_order:stream_side_data=rotation:format=start_time",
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
    let supported = crate::semantic_search::supports_shared_decode(&timing);
    crate::semantic_search::remember_window_support(path, stamp, supported);
    Ok(VideoTiming {
        short_h264: supported
            && stream["codec_name"] == "h264"
            && end_us <= 8_000_000
            && stream["nb_frames"]
                .as_str()
                .and_then(|s| s.parse::<u32>().ok())
                .is_some_and(|n| (1..=150).contains(&n)),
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

fn scan_review(
    path: &Path,
    threshold: u8,
    check: &impl Fn() -> Result<(), String>,
    mut progress: impl Fn(ShotProgress) + Send,
    from_detector: bool,
) -> Result<(Vec<SceneRange>, Option<Review>), String> {
    let VideoTiming {
        origin,
        end_us,
        expected_last,
        ..
    } = probe_timing(path, &check)?;

    let mut detect = |markers: bool| {
        let mut ffmpeg = media_command("ffmpeg")?;
        // Measure luma after scdet so its input, source PTS and score remain unchanged.
        let extra = if markers {
            "scale=8:8:flags=area,format=yuv420p,signalstats,metadata=print:key=lavfi.scd.mafd:file=-:direct=1,metadata=print:key=lavfi.signalstats.YAVG:file=-:direct=1,"
        } else {
            ""
        };
        ffmpeg.args(["-nostdin", "-v", "error", "-xerror", "-copyts", "-threads", "2"])
            .args(INPUT_OPTIONS).arg("-i").arg(path).args([
                "-map", "0:V:0", "-an", "-sn", "-dn", "-filter_threads", "1",
                "-vf", &format!("scale=w='min(320,iw)':h='min(320,ih)':force_original_aspect_ratio=decrease:flags=area,settb=AVTB,scdet=threshold={threshold},{extra}metadata=print:key=lavfi.scd.score:file=-:direct=1"),
                "-fps_mode", "passthrough", "-f", "null", "-",
            ]);
        let notify = &mut progress;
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
                    &*notify,
                    from_detector,
                )
            },
        )
        .map(|(scenes, review)| (scenes, markers.then_some(review)))
    };
    match detect(true) {
        // Older minimal FFmpeg builds passed the original media check without
        // signalstats. Retain their normal cut detection. An explicit marker
        // scan must report the missing filter, never claim a clean result.
        Err(message)
            if from_detector
                && message.contains("No such filter")
                && message.contains("signalstats") =>
        {
            detect(false)
        }
        result => result,
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum CutEvent {
    Progress(ProgressTag, i64),
    Scene(SceneTag, i64, i64, Option<VisualMetrics>),
    Timing(TimingTag, i64, i64),
    Fallback(FallbackTag, u8),
    Signals(SignalsTag, Vec<(i64, u8, u8)>),
    Return(ReturnTag, i64, i64),
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum ReturnTag {
    Return,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum SignalsTag {
    Signals,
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

struct CutDetection {
    engine: ShotEngine,
    threshold: u8,
    enrich: bool,
}

fn scan_amv_tools_review(
    source: &Path,
    root: &Path,
    cache: &Path,
    options: CutDetection,
    auto_decode: bool,
    check: &impl Fn() -> Result<(), String>,
    progress: impl Fn(ShotProgress) + Send,
) -> Result<(Vec<SceneRange>, bool, Review), String> {
    let CutDetection {
        engine,
        threshold,
        enrich,
    } = options;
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
        if engine.nvdec() {
            crate::analysis_worker::SEMANTIC.retire();
        }
    }
    progress(ShotProgress {
        analyzed_us: 0,
        end_us: 0,
        visual: false,
        metadata: true,
        cpu_fallback: false,
        cpu_decode: false,
    });
    let started = Instant::now();
    let timing = probe_timing(source, check)?;
    crate::analysis_worker::profile("FFprobe · durée et timestamps", started);
    let visual = enrich && timing.end_us <= visual_analysis::MAX_DURATION_US;
    let backend = if engine.nvdec() { "nvdec" } else { "cpu" };
    // NVDEC initialization can cost more than decoding an entire short clip.
    // Preserve explicit hardware selection and run the network on CUDA.
    let cpu_decode = auto_decode && engine.hybrid() && engine.nvdec() && timing.short_h264;
    if cpu_decode {
        progress(ShotProgress {
            analyzed_us: 0,
            end_us: timing.end_us,
            visual: false,
            metadata: false,
            cpu_fallback: false,
            cpu_decode,
        });
    }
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
        cpu_decode,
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
    let (scenes, review) = crate::analysis_worker::CUTS.request(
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
        |pipe| {
            read_amv_tools_cuts(BufReader::new(pipe), timing, |mut data| {
                data.cpu_decode = cpu_decode;
                progress(data)
            })
        },
    )?;
    Ok((scenes, visual, review))
}

fn read_amv_tools_cuts(
    mut reader: impl BufRead,
    timing: VideoTiming,
    progress: impl Fn(ShotProgress),
) -> io::Result<(Vec<SceneRange>, Review)> {
    let mut scenes: Vec<SceneRange> = Vec::new();
    let mut tracker = Tracker::default();
    let mut last_signal = i64::MIN;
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
            CutEvent::Return(_, start, end)
                if end < timing.end_us && tracker.reserve_return(start, end) => {}
            CutEvent::Signals(_, values) if values.len() <= 64 => {
                for (pts, luma, motion) in values {
                    if pts < last_signal || pts >= timing.end_us {
                        return Err(io::Error::other("Horodatage vidéo incohérent."));
                    }
                    last_signal = pts;
                    tracker.push(pts, luma.into(), motion.into());
                }
            }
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
                    cpu_decode: false,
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
                    cpu_decode: false,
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
    let review = tracker.finish(timing.end_us, true);
    if !review.valid(scenes[0].start_us, timing.end_us) {
        return Err(io::Error::other("Passages hors de la source vidéo."));
    }
    Ok((scenes, review))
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
    from_detector: bool,
) -> io::Result<(Vec<SceneRange>, Review)> {
    let invalid = |message| io::Error::new(io::ErrorKind::InvalidData, message);
    let mut tracker = Tracker::default();
    let mut motion = None;
    let mut luma = None;
    let mut pts = None;
    let mut last = None;
    let mut start = 0;
    let mut scenes: Vec<SceneRange> = Vec::new();
    let mut reported = Instant::now();
    let mut change_sum = 0.0;
    let mut change_samples = 0_u64;
    let mut before_cut = (0.0, 0_u64);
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
        } else if let Some(value) = line.strip_prefix("lavfi.scd.mafd=") {
            motion = value
                .parse::<f64>()
                .ok()
                .filter(|v| (0.0..=100.0).contains(v));
        } else if let Some(value) = line.strip_prefix("lavfi.signalstats.YAVG=") {
            luma = value
                .parse::<f64>()
                .ok()
                .filter(|v| (0.0..=255.0).contains(v));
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
            let returned = luma
                .take()
                .zip(motion.take())
                .and_then(|(level, change)| tracker.push(time, level, change * 2.56));
            if last.is_none() {
                start = time.max(0);
            } else if from_detector && returned.is_some_and(|edge| edge >= start) {
                // A short A-B-A may trigger both boundaries or only its first
                // one. Undo only that exact boundary, preserving the running
                // change metric for the surrounding shot.
                if returned == Some(start)
                    && let Some(previous) = scenes.pop()
                {
                    start = previous.start_us;
                    change_sum += before_cut.0;
                    change_samples += before_cut.1;
                }
            } else if from_detector && score >= f64::from(threshold) && time > start {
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
                before_cut = (change_sum, change_samples);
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
                    cpu_decode: false,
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
    Ok((scenes, tracker.finish(end_us, from_detector)))
}

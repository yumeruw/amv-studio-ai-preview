use crate::external_process::{background_command, media_command};
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{Manager, State};
use uuid::Uuid;

mod ai_torch_runtime;
mod analysis_worker;
mod app_updates;
mod demo_project;
mod derush_consent;
mod export_process;
mod external_process;
mod intelligence_settings;
mod local_agent;
mod media_dependencies;
mod media_relink;
mod media_server;
mod music_analysis;
mod owned_storage;
mod pack_download;
mod program_display;
mod semantic_model;
mod semantic_search;
mod shot_analysis;
mod shot_fingerprint;
mod store_path;
mod timeline_export;
mod transnet_weights;
mod visual_analysis;
mod wave_recovery;
mod wd_tagger;
use music_analysis::{
    MusicJobs, analyze_music, cancel_music_analysis, check_beat_this_installation,
};
use shot_analysis::{ShotJobs, analyze_video_shots, cancel_video_shots, pick_shot_folder};
use timeline_export::{
    ExportJobs, ProxyJobs, cancel_proxy_video, cancel_timeline_export, detect_h264_hardware,
    export_timeline_mp4, generate_proxy_video, prepare_timeline_export,
};

const SCHEMA_VERSION: u32 = 2;
const RECENT_PROJECTS_VERSION: u32 = 1;
const MAX_RECENT_PROJECTS: usize = 30;
// Enough for 30 extended-length Windows paths, including JSON escaping.
const MAX_RECENT_INDEX_BYTES: u64 = 4 * 1024 * 1024;
// Project JSON contains metadata and references, never the media bytes.
const MAX_PROJECT_BYTES: u64 = 32 * 1024 * 1024;
const RECOVERY_FORMAT_VERSION: u32 = 2;
const MAX_RECOVERY_SNAPSHOTS: usize = 20;
// One complete project plus the source path, fingerprint and recovery metadata.
// The project itself remains subject to MAX_PROJECT_BYTES.
const MAX_RECOVERY_SNAPSHOT_BYTES: u64 = MAX_PROJECT_BYTES + 1024 * 1024;
const MAX_RECOVERY_STORAGE_BYTES: u64 = 128 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ProjectDocument {
    pub id: String,
    pub name: String,
    pub resolution: String,
    pub fps: f64,
    /// Unix timestamp in milliseconds.
    pub created_at: i64,
    /// Unix timestamp in milliseconds.
    pub modified_at: i64,
    pub schema_version: u32,
    #[serde(default)]
    pub media: Vec<MediaReference>,
    #[serde(default)]
    pub timeline: TimelineData,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub studio_direction: Option<StudioDirection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub studio_sources: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct StudioDirection {
    music: String,
    global: String,
    density: f64,
    sections: std::collections::BTreeMap<String, StudioSectionIntent>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    cuts: std::collections::BTreeMap<String, String>,
    #[serde(rename = "globalCriteria", skip_serializing_if = "Option::is_none")]
    global_criteria: Option<StudioCriteria>,
    #[serde(rename = "globalAvoid", skip_serializing_if = "Option::is_none")]
    global_avoid: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    excluded: Vec<StudioExcludedRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    story: Option<StudioStory>,
    #[serde(
        default,
        rename = "replacementRates",
        skip_serializing_if = "Option::is_none"
    )]
    replacement_rates: Option<ReplacementRates>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct ReplacementRates {
    min: f64,
    max: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct StudioStory {
    #[serde(skip_serializing_if = "Option::is_none")]
    lead: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    supporting: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    arc: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preferences: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    decisions: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    chronology: Option<StudioChronology>,
    #[serde(skip_serializing_if = "Option::is_none")]
    events: Option<Vec<StudioStoryEvent>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum StudioChronology {
    Source,
    Free,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct StudioStoryEvent {
    description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    section: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct StudioSectionIntent {
    mode: StudioDirectionMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(flatten)]
    criteria: StudioCriteria,
    #[serde(skip_serializing_if = "Option::is_none")]
    avoid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pace: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    intensity: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct StudioCriteria {
    #[serde(skip_serializing_if = "Option::is_none")]
    prefer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    action: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mood: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    progression: Option<StudioProgression>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum StudioProgression {
    Rise,
    Fall,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct StudioExcludedRange {
    source: String,
    start_us: u64,
    end_us: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum StudioDirectionMode {
    Inherit,
    Auto,
    Custom,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MediaType {
    Video,
    Audio,
    Image,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MediaReference {
    pub id: String,
    pub path: String,
    pub name: String,
    pub media_type: MediaType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
    /// Runtime-only status, recalculated whenever a project is opened.
    #[serde(default)]
    pub missing: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct TimelineData {
    #[serde(default)]
    pub tracks: Vec<TimelineTrack>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub markers: Vec<TimelineMarker>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TimelineMarker {
    pub id: String,
    pub frame: u64,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TimelineTrack {
    pub id: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub locked: bool,
    pub name: String,
    pub kind: MediaType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio: Option<TrackAudioSettings>,
    #[serde(default)]
    pub clips: Vec<TimelineClip>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct TrackAudioSettings {
    pub muted: bool,
    pub solo: bool,
    /// Per-track gain. 0 dB is neutral; the current mixer intentionally caps at 0 dB.
    pub volume_db: f64,
}

impl Default for TrackAudioSettings {
    fn default() -> Self {
        Self {
            muted: false,
            solo: false,
            volume_db: 0.0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TimelineClip {
    pub id: String,
    pub media_id: String,
    pub start: FrameTime,
    pub source_in: FrameTime,
    pub duration: FrameTime,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub playback_rate: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transform: Option<ClipTransform>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio: Option<ClipAudioSettings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locked_for_agent: Option<bool>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct ClipTransform {
    pub x: f64,
    pub y: f64,
    pub zoom: f64,
    pub rotation: f64,
    pub opacity: f64,
}

impl ClipTransform {
    fn is_valid(self) -> bool {
        (-100.0..=100.0).contains(&self.x)
            && (-100.0..=100.0).contains(&self.y)
            && (10.0..=400.0).contains(&self.zoom)
            && (-180.0..=180.0).contains(&self.rotation)
            && (0.0..=100.0).contains(&self.opacity)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct ClipAudioSettings {
    pub muted: bool,
    /// Per-clip attenuation. Exact silence is represented by `muted`.
    pub volume_db: f64,
}

impl Default for ClipAudioSettings {
    fn default() -> Self {
        Self {
            muted: false,
            volume_db: 0.0,
        }
    }
}

/// Frame position on an explicit rational timebase; no floating point time drift.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct FrameTime {
    pub value: i64,
    pub timebase_num: u32,
    pub timebase_den: u32,
}

#[derive(Debug, Deserialize)]
pub struct CreateRequest {
    name: String,
    #[serde(default = "default_project_resolution")]
    resolution: String,
    #[serde(default = "default_project_fps")]
    fps: f64,
}

fn default_project_resolution() -> String {
    "1080p".to_string()
}

fn default_project_fps() -> f64 {
    30.0
}

#[derive(Debug, Serialize)]
pub struct ProjectSummary {
    pub id: String,
    pub path: String,
    pub name: String,
    pub resolution: String,
    pub fps: f64,
    pub created_at: i64,
    pub modified_at: i64,
    pub schema_version: u32,
    pub media_count: usize,
}

#[derive(Default)]
struct ProjectSessions {
    sessions: Mutex<HashMap<String, ProjectSession>>,
    save_lock: Mutex<()>,
    recent_projects_lock: Mutex<()>,
    proxy_cache_lock: Mutex<Option<fs::File>>,
}

#[derive(Debug, Clone)]
struct ProjectSession {
    path: PathBuf,
    project_id: String,
    last_saved_content: Vec<u8>,
    proxies: HashSet<PathBuf>,
    proxy_access: HashSet<PathBuf>,
    media_paths: HashSet<PathBuf>,
    relink_candidates: Option<std::sync::Arc<media_relink::Candidates>>,
}

#[derive(Debug, Serialize)]
struct ProjectSessionResponse {
    session_id: String,
    path: String,
    document: ProjectDocument,
}

#[derive(Debug, Serialize, Deserialize)]
struct RecentProjectsIndex {
    version: u32,
    paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct RecoveryBaseline {
    sha256: [u8; 32],
    modified_at: i64,
}

impl RecoveryBaseline {
    fn fingerprint(bytes: &[u8]) -> [u8; 32] {
        use sha2::{Digest, Sha256};
        Sha256::digest(bytes).into()
    }

    fn new(bytes: &[u8], document: &ProjectDocument) -> Self {
        Self {
            sha256: Self::fingerprint(bytes),
            modified_at: document.modified_at,
        }
    }

    fn matching_source(&self, path: &Path, project_id: &str) -> Option<(Vec<u8>, ProjectDocument)> {
        let canonical = canonical_existing_project_path(path).ok()?;
        if path_key(&canonical) != path_key(path) {
            return None;
        }
        let bytes = read_project_file(&canonical).ok()?;
        if Self::fingerprint(&bytes) != self.sha256 {
            return None;
        }
        let saved = decode_project_content(&bytes).ok()?;
        (saved.id == project_id && saved.modified_at == self.modified_at).then_some((bytes, saved))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RecoverySnapshot {
    format_version: u32,
    recovery_id: String,
    project_id: String,
    project: ProjectDocument,
    /// Canonical source path is runtime metadata and never enters `.amvproj`.
    source_path: Option<PathBuf>,
    /// v1 embedded a second, escaped copy of the entire project. Only read it
    /// for migration. New snapshots fingerprint the original bytes instead.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    base_content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    baseline: Option<RecoveryBaseline>,
    captured_at: i64,
}

#[derive(Debug, Serialize)]
struct RecoverySnapshotSummary {
    recovery_id: String,
    project_id: String,
    project_name: String,
    captured_at: i64,
    last_saved_at: Option<i64>,
    source_path: Option<String>,
    source_state: String,
}

#[derive(Debug, Serialize)]
struct RecoveryListResponse {
    snapshots: Vec<RecoverySnapshotSummary>,
    warnings: Vec<String>,
}

#[derive(Debug, Serialize)]
struct RecoverySnapshotResponse {
    recovery_id: String,
    captured_at: i64,
}

#[derive(Debug, Serialize)]
struct RecoveryRestoreResponse {
    recovery_id: String,
    document: ProjectDocument,
    session_id: Option<String>,
    path: Option<String>,
    source_changed: bool,
}

fn now_millis() -> Result<i64, String> {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| format!("Clock error: {e}"))?
        .as_millis();
    i64::try_from(millis).map_err(|e| format!("Clock value out of range: {e}"))
}

fn size_limit_error(limit: u64) -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        format!(
            "Le fichier dépasse la taille maximale de {} Mio.",
            limit / (1024 * 1024)
        ),
    )
}

fn read_limited_file(path: &Path, limit: u64) -> io::Result<Vec<u8>> {
    let (file, size) = open_regular_file(path)?;
    read_limited_handle(&file, size, limit)
}

fn open_regular_file(path: &Path) -> io::Result<(fs::File, u64)> {
    if !fs::metadata(path)?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Un fichier ordinaire est requis.",
        ));
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // A FIFO can replace the regular file before the open. Inspect the
        // opened handle below without waiting for a writer in that case.
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Un fichier ordinaire est requis.",
        ));
    }
    Ok((file, metadata.len()))
}

fn read_limited_handle(file: &fs::File, size: u64, limit: u64) -> io::Result<Vec<u8>> {
    if size > limit {
        return Err(size_limit_error(limit));
    }

    // The file can grow after metadata is read. Probe one extra byte without
    // expanding the buffer or parsing a truncated document.
    let mut reader = file.take(limit);
    let mut bytes = Vec::new();
    reader.read_to_end(&mut bytes)?;
    if bytes.len() as u64 == limit && reader.into_inner().read(&mut [0])? != 0 {
        return Err(size_limit_error(limit));
    }
    Ok(bytes)
}

fn read_project_file(path: &Path) -> io::Result<Vec<u8>> {
    read_limited_file(path, MAX_PROJECT_BYTES)
}

fn validate_project_name(name: &str) -> Result<(), String> {
    if name.trim().is_empty() {
        return Err("Project name cannot be empty".into());
    }
    if name.chars().count() > 255 || name.chars().any(char::is_control) {
        return Err("Project name is invalid or exceeds 255 characters".into());
    }
    Ok(())
}

/// The same allowlist governs project creation, reopening and export.
fn project_dimensions(resolution: &str) -> Option<(u32, u32)> {
    match resolution {
        "480p" => Some((854, 480)),
        "720p" => Some((1280, 720)),
        "1080p" => Some((1920, 1080)),
        "1440p" => Some((2560, 1440)),
        "2160p" => Some((3840, 2160)),
        "480x854" => Some((480, 854)),
        "720x1280" => Some((720, 1280)),
        "1080x1920" => Some((1080, 1920)),
        "1440x2560" => Some((1440, 2560)),
        "2160x3840" => Some((2160, 3840)),
        "480x480" => Some((480, 480)),
        "720x720" => Some((720, 720)),
        "1080x1080" => Some((1080, 1080)),
        "1440x1440" => Some((1440, 1440)),
        "2160x2160" => Some((2160, 2160)),
        _ => None,
    }
}

fn validate_params(resolution: &str, fps: f64) -> Result<(), String> {
    if project_dimensions(resolution).is_none() {
        return Err("Unsupported project resolution".into());
    }
    if project_frame_rate(fps).is_none() {
        return Err("Unsupported project FPS".into());
    }
    Ok(())
}

/// Project files store a numeric fps for v2 compatibility. Known decimal
/// aliases and their exact NTSC ratios resolve to one canonical rational rate.
fn project_frame_rate(fps: f64) -> Option<(u32, u32)> {
    const EPSILON: f64 = 1e-9;
    let supported = [
        (23.976, 24_000, 1_001),
        (24_000.0 / 1_001.0, 24_000, 1_001),
        (24.0, 24, 1),
        (25.0, 25, 1),
        (29.97, 30_000, 1_001),
        (30_000.0 / 1_001.0, 30_000, 1_001),
        (30.0, 30, 1),
        (50.0, 50, 1),
        (59.94, 60_000, 1_001),
        (60_000.0 / 1_001.0, 60_000, 1_001),
        (60.0, 60, 1),
        (120.0, 120, 1),
    ];
    if !fps.is_finite() {
        return None;
    }
    supported
        .iter()
        .find(|(alias, _, _)| (fps - alias).abs() <= EPSILON)
        .map(|(_, numerator, denominator)| (*numerator, *denominator))
}

fn validate_document(document: &ProjectDocument) -> Result<(), String> {
    if !valid_project_id(&document.id) {
        return Err("Invalid project identifier".into());
    }
    validate_project_name(&document.name)?;
    validate_params(&document.resolution, document.fps)?;
    if document.studio_sources.as_ref().is_some_and(|sources| {
        sources.len() > 25_000
            || sources
                .iter()
                .any(|source| source.is_empty() || source.len() > 32_768 || source.contains('\0'))
    }) {
        return Err("Invalid Studio source selection".into());
    }
    if let Some(direction) = &document.studio_direction {
        let percent = |value: f64| (0.0..=100.0).contains(&value);
        let fits = |text: &str| text.chars().count() <= 400;
        let valid_section = |id: &str| {
            id.len() <= 40
                && id.split_once(':').is_some_and(|(start, end)| {
                    (start == "gap" || start.parse::<u64>().is_ok()) && end.parse::<u64>().is_ok()
                })
        };
        let valid_criteria = |entry: &StudioCriteria| {
            [&entry.prefer, &entry.action, &entry.mood]
                .into_iter()
                .flatten()
                .all(|text| fits(text))
        };
        if direction.music.len() > 32_768
            || !fits(&direction.global)
            || !direction.global_avoid.as_deref().is_none_or(fits)
            || !direction
                .global_criteria
                .as_ref()
                .is_none_or(valid_criteria)
            || direction.story.as_ref().is_some_and(|story| {
                [
                    &story.lead,
                    &story.supporting,
                    &story.arc,
                    &story.preferences,
                    &story.decisions,
                ]
                .into_iter()
                .flatten()
                .any(|text| !fits(text))
                    || story.events.as_ref().is_some_and(|events| {
                        events.len() > 12
                            || events.iter().any(|entry| {
                                entry.description.trim().is_empty()
                                    || !fits(&entry.description)
                                    || !entry.section.as_deref().is_none_or(valid_section)
                            })
                    })
            })
            || !percent(direction.density)
            || direction.replacement_rates.as_ref().is_some_and(|rates| {
                !(0.9..=1.0).contains(&rates.min) || !(1.0..=1.1).contains(&rates.max)
            })
            || direction.sections.len() > 512
            || direction.cuts.len() > 2_000
            || direction.excluded.len() > 500
            || direction.excluded.iter().any(|range| {
                range.source.is_empty()
                    || range.source.len() > 32_768
                    || range.start_us >= range.end_us
                    || range.end_us > 9_007_199_254_740_991
            })
            || direction
                .cuts
                .iter()
                .any(|(id, text)| id.len() > 15 || id.parse::<u64>().is_err() || !fits(text))
            || direction.sections.iter().any(|(id, entry)| {
                !valid_section(id)
                    || !entry.pace.is_none_or(percent)
                    || !entry.intensity.is_none_or(percent)
                    || !valid_criteria(&entry.criteria)
                    || [&entry.description, &entry.avoid]
                        .into_iter()
                        .flatten()
                        .any(|text| !fits(text))
            })
        {
            return Err("Invalid Studio art direction".into());
        }
    }
    if document.schema_version != SCHEMA_VERSION {
        return Err(format!(
            "Unsupported project schema version {}",
            document.schema_version
        ));
    }
    let mut media_by_id = HashMap::new();
    let mut paths = std::collections::HashSet::new();
    let mut track_ids = std::collections::HashSet::new();
    let mut clip_ids = std::collections::HashSet::new();
    let mut marker_ids = std::collections::HashSet::new();
    let mut marker_frames = std::collections::HashSet::new();
    for marker in &document.timeline.markers {
        if marker.id.trim().is_empty()
            || marker.id.len() > 128
            || marker.label.trim().is_empty()
            || marker.label.chars().count() > 100
            || marker.label.chars().any(char::is_control)
            || marker.frame > 9_007_199_254_740_991
            || !marker_ids.insert(marker.id.as_str())
            || !marker_frames.insert(marker.frame)
        {
            return Err("Invalid or duplicate timeline marker".into());
        }
    }
    for media in &document.media {
        if media.path.trim().is_empty() {
            return Err("Media path cannot be empty".into());
        }
        if media.name.trim().is_empty() {
            return Err("Media name cannot be empty".into());
        }
        Uuid::parse_str(&media.id).map_err(|_| "Invalid media identifier".to_string())?;
        if media_by_id
            .insert(media.id.to_ascii_lowercase(), media)
            .is_some()
        {
            return Err("Duplicate media identifier".into());
        }
        if !paths.insert(path_key(Path::new(&media.path))) {
            return Err("Duplicate media path".into());
        }
    }
    for track in &document.timeline.tracks {
        if track.id.trim().is_empty() {
            return Err("Timeline track identifier cannot be empty".into());
        }
        if !track_ids.insert(track.id.as_str()) {
            return Err("Duplicate timeline track identifier".into());
        }
        if let Some(audio) = &track.audio
            && (!audio.volume_db.is_finite() || !(-60.0..=0.0).contains(&audio.volume_db))
        {
            return Err("Timeline track audio volume must be between -60 and 0 dB".into());
        }

        let mut clip_intervals = Vec::with_capacity(track.clips.len());
        for clip in &track.clips {
            if clip.id.trim().is_empty() {
                return Err("Timeline clip identifier cannot be empty".into());
            }
            if !clip_ids.insert(clip.id.as_str()) {
                return Err("Duplicate timeline clip identifier".into());
            }
            if let Some(audio) = &clip.audio
                && (!audio.volume_db.is_finite() || !(-60.0..=0.0).contains(&audio.volume_db))
            {
                return Err("Timeline clip audio volume must be between -60 and 0 dB".into());
            }
            let media = media_by_id
                .get(&clip.media_id.to_ascii_lowercase())
                .ok_or("Timeline clip references unknown media")?;
            let expected_track_kind = if media.media_type == MediaType::Audio {
                MediaType::Audio
            } else {
                MediaType::Video
            };
            if track.kind != expected_track_kind {
                return Err("Timeline clip media type does not match its track".into());
            }

            let start_seconds = validate_frame_time(&clip.start, "clip start")?;
            let source_in_seconds = validate_frame_time(&clip.source_in, "clip source_in")?;
            let duration_seconds = validate_frame_time(&clip.duration, "clip duration")?;
            let rate = clip.playback_rate.unwrap_or(1.0);
            if !(0.25..=4.0).contains(&rate) || rate != 1.0 && media.media_type != MediaType::Video
            {
                return Err("Timeline clip playback rate is invalid".into());
            }
            if let Some(transform) = clip.transform
                && (media.media_type == MediaType::Audio || !transform.is_valid())
            {
                return Err("Timeline clip transform is invalid".into());
            }
            if clip.start.value < 0 {
                return Err("Timeline clip start cannot be negative".into());
            }
            if clip.source_in.value < 0 {
                return Err("Timeline clip source_in cannot be negative".into());
            }
            if clip.duration.value <= 0 {
                return Err("Timeline clip duration must be greater than zero".into());
            }
            let end_seconds = start_seconds + duration_seconds;
            if !end_seconds.is_finite() || end_seconds <= start_seconds {
                return Err("Timeline clip interval is invalid".into());
            }
            if media.media_type != MediaType::Image
                && let Some(source_duration) = media
                    .metadata
                    .as_ref()
                    .and_then(|metadata| metadata.get("duration_seconds"))
            {
                let source_duration = source_duration
                    .as_f64()
                    .ok_or_else(|| "Timeline source duration metadata is invalid".to_string())?;
                if !source_duration.is_finite()
                    || source_duration < 0.0
                    || source_in_seconds + duration_seconds * rate > source_duration + 1e-7
                {
                    return Err("Timeline clip exceeds the available media duration".into());
                }
            }
            clip_intervals.push((start_seconds, end_seconds));
        }

        // The editing model forbids overlaps within one track, while clips on
        // separate tracks may overlap to form visual or audio layers.
        clip_intervals.sort_by(|left, right| left.0.total_cmp(&right.0));
        let mut previous_end = None;
        for (start, end) in clip_intervals {
            if previous_end.is_some_and(|previous| start < previous - 1e-9) {
                return Err(format!("Timeline clips overlap on track '{}'", track.name));
            }
            previous_end = Some(end);
        }
    }
    Ok(())
}

fn validate_frame_time(time: &FrameTime, field: &str) -> Result<f64, String> {
    if time.timebase_num == 0 || time.timebase_den == 0 {
        return Err(format!("Timeline {field} timebase values must be nonzero"));
    }
    // JavaScript uses IEEE-754 numbers for the project document. Reject integer
    // values it cannot represent exactly before they cross the Rust/React IPC boundary.
    if time.value.unsigned_abs() > 9_007_199_254_740_991 {
        return Err(format!(
            "Timeline {field} value exceeds the safe numeric range"
        ));
    }
    let seconds = time.value as f64 * time.timebase_num as f64 / time.timebase_den as f64;
    if !seconds.is_finite() {
        return Err(format!("Timeline {field} value must be finite"));
    }
    Ok(seconds)
}

fn valid_project_id(id: &str) -> bool {
    if Uuid::parse_str(id).is_ok() {
        return true;
    }
    // The original v1 app used a seconds-nanoseconds identifier.
    let Some((seconds, nanos)) = id.split_once('-') else {
        return false;
    };
    !seconds.is_empty()
        && seconds.bytes().all(|byte| byte.is_ascii_digit())
        && nanos.len() == 9
        && nanos.bytes().all(|byte| byte.is_ascii_digit())
}

fn normalized_path_key(path: &Path) -> String {
    let normalized = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    path_key(&normalized)
}

fn path_key(path: &Path) -> String {
    let value = path.to_string_lossy();
    if cfg!(windows) || is_windows_style_path(&value) {
        value.replace('/', "\\").to_lowercase()
    } else {
        value.into_owned()
    }
}

fn is_windows_style_path(value: &str) -> bool {
    let bytes = value.as_bytes();
    (bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/'))
        || value.starts_with(r"\\")
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyProjectV1 {
    id: String,
    name: String,
    resolution: String,
    fps: f64,
    created_at: i64,
    schema_version: u32,
}

fn decode_project(json: &str) -> Result<ProjectDocument, String> {
    decode_project_with_version(json).map(|(document, _)| document)
}

fn decode_project_with_version(json: &str) -> Result<(ProjectDocument, u64), String> {
    // The usual case is a current project. Deserialize it directly so thousands
    // of clips are not first allocated as a second, generic JSON tree.
    // Never retry a rejected document through Value. A map would silently
    // discard duplicate fields, including a conflicting schema version.
    #[derive(Deserialize)]
    struct Version {
        schema_version: u64,
    }
    let version = match serde_json::from_str::<ProjectDocument>(json) {
        Ok(document) if document.schema_version == SCHEMA_VERSION => {
            validate_document(&document)?;
            return Ok((document, u64::from(SCHEMA_VERSION)));
        }
        Ok(document) => u64::from(document.schema_version),
        Err(error) => {
            let header = serde_json::from_str::<Version>(json)
                .map_err(|e| format!("Project JSON is invalid: {e}"))?;
            if header.schema_version == u64::from(SCHEMA_VERSION) {
                return Err(format!("Project document is invalid: {error}"));
            }
            header.schema_version
        }
    };
    let document = match version {
        1 => {
            // Migration rewrites the original. Reject any data v1 cannot preserve.
            let old: LegacyProjectV1 = serde_json::from_str(json)
                .map_err(|e| format!("Version 1 project is invalid: {e}"))?;
            if old.schema_version != 1 || !valid_project_id(&old.id) {
                return Err("Invalid version 1 project".into());
            }
            let modified_at = old.created_at.saturating_mul(1000);
            ProjectDocument {
                studio_direction: None,
                studio_sources: None,
                id: old.id,
                name: old.name,
                resolution: old.resolution,
                fps: old.fps,
                created_at: modified_at,
                modified_at,
                schema_version: SCHEMA_VERSION,
                media: Vec::new(),
                timeline: TimelineData::default(),
            }
        }
        other => return Err(format!("Unsupported project schema version {other}")),
    };
    validate_document(&document)?;
    Ok((document, version))
}

fn project_path(dir: &Path, id: &str) -> Result<PathBuf, String> {
    if !valid_project_id(id) {
        return Err("Invalid project identifier".into());
    }
    Ok(dir.join(format!("{id}.amvproj")))
}

fn validate_project_extension(path: &Path) -> Result<(), String> {
    if path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("amvproj"))
    {
        Ok(())
    } else {
        Err("Project file must use the .amvproj extension".into())
    }
}

fn canonical_existing_project_path(path: &Path) -> Result<PathBuf, String> {
    validate_project_extension(path)?;
    if !path.is_absolute() {
        return Err("Project file path must be absolute".into());
    }

    let canonical = fs::canonicalize(path)
        .map_err(|error| format!("Could not resolve project file path: {error}"))?;
    if !canonical.is_file() {
        return Err("Project path does not identify a file".into());
    }
    validate_project_extension(&canonical)?;
    Ok(canonical)
}

fn canonical_new_project_path(path: &Path) -> Result<PathBuf, String> {
    validate_project_extension(path)?;
    if !path.is_absolute() {
        return Err("Project file path must be absolute".into());
    }

    let file_name = path
        .file_name()
        .ok_or_else(|| "Project file path has no file name".to_string())?;
    let parent = path
        .parent()
        .ok_or_else(|| "Project file path has no parent directory".to_string())?;
    let canonical_parent = fs::canonicalize(parent)
        .map_err(|error| format!("Could not resolve project directory: {error}"))?;
    if !canonical_parent.is_dir() {
        return Err("Project parent path is not a directory".into());
    }

    let canonical_target = canonical_parent.join(file_name);
    if canonical_target.exists() {
        return Err("A project file already exists at the selected path".into());
    }
    Ok(canonical_target)
}

fn register_project_session(
    sessions: &ProjectSessions,
    path: PathBuf,
    last_saved_content: Vec<u8>,
) -> Result<ProjectSessionResponse, String> {
    let document = decode_project_content(&last_saved_content)?;
    register_decoded_project_session(sessions, path, last_saved_content, document)
}

fn register_decoded_project_session(
    sessions: &ProjectSessions,
    path: PathBuf,
    last_saved_content: Vec<u8>,
    mut document: ProjectDocument,
) -> Result<ProjectSessionResponse, String> {
    let project_id = document.id.clone();
    for media in &mut document.media {
        media.missing = true;
    }

    let session_id = Uuid::new_v4().to_string();
    sessions
        .sessions
        .lock()
        .map_err(|_| "Project session registry is unavailable".to_string())?
        .insert(
            session_id.clone(),
            ProjectSession {
                path: path.clone(),
                project_id,
                last_saved_content,
                proxies: HashSet::new(),
                proxy_access: HashSet::new(),
                media_paths: HashSet::new(),
                relink_candidates: None,
            },
        );

    Ok(ProjectSessionResponse {
        session_id,
        path: path.to_string_lossy().into_owned(),
        document,
    })
}

#[tauri::command]
fn create_draft_session(
    app: tauri::AppHandle,
    document: ProjectDocument,
    sessions: State<'_, ProjectSessions>,
) -> Result<ProjectSessionResponse, String> {
    let _work = app_updates::AppUpdates::begin_work(&app)?;
    register_draft_session(sessions.inner(), document)
}

fn register_draft_session(
    sessions: &ProjectSessions,
    document: ProjectDocument,
) -> Result<ProjectSessionResponse, String> {
    validate_document(&document)?;
    let session_id = Uuid::new_v4().to_string();
    sessions.sessions.lock().map_err(|e| e.to_string())?.insert(
        session_id.clone(),
        ProjectSession {
            // Drafts have no file or relative media base. File-only operations
            // continue to require a saved project.
            path: PathBuf::new(),
            project_id: document.id.clone(),
            last_saved_content: Vec::new(),
            proxies: HashSet::new(),
            proxy_access: HashSet::new(),
            media_paths: HashSet::new(),
            relink_candidates: None,
        },
    );
    Ok(ProjectSessionResponse {
        session_id,
        path: String::new(),
        document,
    })
}

fn resolve_project_session(
    sessions: &ProjectSessions,
    session_id: &str,
    document_id: &str,
) -> Result<ProjectSession, String> {
    checked_project_session(sessions, session_id, document_id, Clone::clone)
}

fn require_saved_project(
    sessions: &ProjectSessions,
    session_id: &str,
    document_id: &str,
) -> Result<(), String> {
    // Agent frame requests only need a session check. Never copy the project
    // bytes, proxy sets and media permissions for each inspected frame.
    checked_project_session(sessions, session_id, document_id, |_| ())
}

fn checked_project_session<T>(
    sessions: &ProjectSessions,
    session_id: &str,
    document_id: &str,
    snapshot: impl FnOnce(&ProjectSession) -> T,
) -> Result<T, String> {
    let registry = sessions
        .sessions
        .lock()
        .map_err(|_| "Project session registry is unavailable".to_string())?;
    let session = registry
        .get(session_id)
        .ok_or_else(|| "Unknown project session".to_string())?;

    if session.project_id != document_id {
        return Err("Project document identifier does not match its session".into());
    }
    if session.path.as_os_str().is_empty() {
        return Err("saveProjectFirst".into());
    }
    let path = session.path.clone();
    let result = snapshot(session);
    drop(registry);
    if !path.is_file() {
        return Err("Project file was moved, deleted, or is inaccessible".into());
    }

    let current_path = fs::canonicalize(&path)
        .map_err(|_| "Project file was moved, deleted, or is inaccessible".to_string())?;
    if current_path != path {
        return Err("Project file location changed after it was opened".into());
    }

    Ok(result)
}

#[cfg(windows)]
fn publish_new_temp_file(temp_path: &Path, final_path: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;

    const MOVEFILE_WRITE_THROUGH: u32 = 0x0000_0008;

    #[link(name = "Kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(existing_file: *const u16, new_file: *const u16, flags: u32) -> i32;
    }

    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    let temp_wide = wide(temp_path);
    let final_wide = wide(final_path);
    // Without MOVEFILE_REPLACE_EXISTING, a competing creator cannot be overwritten.
    let result = unsafe {
        MoveFileExW(
            temp_wide.as_ptr(),
            final_wide.as_ptr(),
            MOVEFILE_WRITE_THROUGH,
        )
    };
    if result != 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(windows)]
fn replace_existing_temp_file(temp_path: &Path, final_path: &Path) -> io::Result<()> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;

    const MOVEFILE_WRITE_THROUGH: u32 = 0x0000_0008;

    #[link(name = "Kernel32")]
    unsafe extern "system" {
        fn ReplaceFileW(
            replaced_file: *const u16,
            replacement_file: *const u16,
            backup_file: *const u16,
            flags: u32,
            exclude: *mut c_void,
            reserved: *mut c_void,
        ) -> i32;
        fn MoveFileExW(existing_file: *const u16, new_file: *const u16, flags: u32) -> i32;
    }

    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    let final_wide = wide(final_path);
    let temp_wide = wide(temp_path);

    // ReplaceFileW performs the replacement on Windows. Keep a backup so that
    // documented partial-failure states cannot discard the last valid project.
    let backup_path = final_path.with_file_name(format!(
        ".{}.{}.bak",
        final_path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("project"),
        Uuid::new_v4()
    ));
    let backup_wide = wide(&backup_path);
    let result = unsafe {
        ReplaceFileW(
            final_wide.as_ptr(),
            temp_wide.as_ptr(),
            backup_wide.as_ptr(),
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if result != 0 {
        if let Err(error) = fs::remove_file(&backup_path) {
            eprintln!(
                "Warning: could not remove successful-save backup '{}': {error}",
                backup_path.display()
            );
        }
        return Ok(());
    }

    let error = io::Error::last_os_error();
    if backup_path.exists() && !final_path.exists() {
        let restored = unsafe {
            MoveFileExW(
                backup_wide.as_ptr(),
                final_wide.as_ptr(),
                MOVEFILE_WRITE_THROUGH,
            )
        };
        if restored == 0 {
            return Err(io::Error::new(
                error.kind(),
                format!(
                    "{error}; previous project remains at '{}': {}",
                    backup_path.display(),
                    io::Error::last_os_error()
                ),
            ));
        }
    }
    Err(error)
}

#[cfg(windows)]
fn windows_api_path(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Component, Prefix};

    // MoveFileExW stops translating separators once we add the extended prefix.
    // Leave verbatim paths and device namespaces untouched.
    let local_drive = matches!(
        path.components().next(),
        Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_))
    );
    let mut path = path.as_os_str().encode_wide().collect::<Vec<_>>();
    if local_drive {
        for unit in &mut path {
            if *unit == b'/' as u16 {
                *unit = b'\\' as u16;
            }
        }
    }
    const EXTENDED_PREFIX: &[u16] = &[b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];
    if !path.starts_with(EXTENDED_PREFIX) {
        if path.starts_with(&[b'\\' as u16, b'\\' as u16]) {
            path.drain(..2);
            let mut extended_unc = "\\\\?\\UNC\\".encode_utf16().collect::<Vec<_>>();
            extended_unc.append(&mut path);
            path = extended_unc;
        } else {
            let mut extended = EXTENDED_PREFIX.to_vec();
            extended.append(&mut path);
            path = extended;
        }
    }
    path.push(0);
    path
}

#[cfg(windows)]
fn publish_thumbnail_temp_file(temp_path: &Path, final_path: &Path) -> io::Result<()> {
    replace_thumbnail_temp_file(temp_path, final_path, true)
}

#[cfg(windows)]
fn replace_thumbnail_temp_file(
    temp_path: &Path,
    final_path: &Path,
    durable: bool,
) -> io::Result<()> {
    const MOVEFILE_REPLACE_EXISTING: u32 = 0x0000_0001;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x0000_0008;

    #[link(name = "Kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(existing_file: *const u16, new_file: *const u16, flags: u32) -> i32;
    }

    let temp_wide = windows_api_path(temp_path);
    let final_wide = windows_api_path(final_path);
    let result = unsafe {
        MoveFileExW(
            temp_wide.as_ptr(),
            final_wide.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | if durable { MOVEFILE_WRITE_THROUGH } else { 0 },
        )
    };
    if result != 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(not(windows))]
fn publish_thumbnail_temp_file(temp_path: &Path, final_path: &Path) -> io::Result<()> {
    fs::rename(temp_path, final_path)
}

#[cfg(windows)]
fn publish_temp_file(temp_path: &Path, final_path: &Path) -> io::Result<()> {
    if final_path.exists() {
        replace_existing_temp_file(temp_path, final_path)
    } else {
        publish_new_temp_file(temp_path, final_path)
    }
}

#[cfg(not(windows))]
fn publish_temp_file(temp_path: &Path, final_path: &Path) -> io::Result<()> {
    fs::rename(temp_path, final_path)
}

#[cfg(not(windows))]
fn publish_new_temp_file(temp_path: &Path, final_path: &Path) -> io::Result<()> {
    fs::hard_link(temp_path, final_path)?;
    if let Err(error) = fs::remove_file(temp_path) {
        eprintln!(
            "Warning: could not remove temporary project file '{}': {error}",
            temp_path.display()
        );
    }
    Ok(())
}

#[cfg(not(windows))]
fn replace_existing_temp_file(temp_path: &Path, final_path: &Path) -> io::Result<()> {
    if !final_path.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            "Project file no longer exists",
        ));
    }
    fs::rename(temp_path, final_path)
}

#[derive(Clone, Copy)]
enum ProjectWriteMode {
    Replace,
    CreateNew,
    ReplaceExisting,
}

fn save_project_to_dir(document: &ProjectDocument, dir: &Path) -> Result<(), String> {
    validate_document(document)?;
    fs::create_dir_all(dir).map_err(|e| format!("Failed to create projects directory: {e}"))?;
    let final_path = project_path(dir, &document.id)?;
    save_project_to_path(document, &final_path, ProjectWriteMode::Replace)
}

fn register_created_project_session(
    sessions: &ProjectSessions,
    path: PathBuf,
    expected_content: &[u8],
    actual_content: Vec<u8>,
) -> Result<ProjectSessionResponse, String> {
    if actual_content != expected_content {
        return Err("Project file changed after creation; session was not registered".into());
    }
    register_project_session(sessions, path, actual_content)
}

fn save_project_to_path(
    document: &ProjectDocument,
    final_path: &Path,
    mode: ProjectWriteMode,
) -> Result<(), String> {
    save_project_to_path_with_expected_content(document, final_path, mode, None).map(|_| ())
}

fn save_project_to_path_if_unchanged(
    document: &ProjectDocument,
    final_path: &Path,
    expected_content: &[u8],
) -> Result<Vec<u8>, String> {
    save_project_to_path_with_expected_content(
        document,
        final_path,
        ProjectWriteMode::ReplaceExisting,
        Some(expected_content),
    )
}

struct LockedProjectFile(same_file::Handle);

impl Drop for LockedProjectFile {
    fn drop(&mut self) {
        // A child being launched may briefly hold a copy of the descriptor.
        let _ = self.0.as_file().unlock();
    }
}

// Keep the lock on the checked file through replacement. Another instance
// may have replaced the path between open and try_lock, even with equal bytes.
fn lock_project_for_save(path: &Path, expected: &[u8]) -> io::Result<LockedProjectFile> {
    let (file, size) = open_regular_file(path)?;
    let handle = same_file::Handle::from_file(file)?;
    handle.as_file().try_lock()?;
    let locked = LockedProjectFile(handle);
    if read_limited_handle(locked.0.as_file(), size, MAX_PROJECT_BYTES)? != expected
        || fs::symlink_metadata(path)?.file_type().is_symlink()
        || same_file::Handle::from_file(open_regular_file(path)?.0)? != locked.0
    {
        return Err(io::ErrorKind::WouldBlock.into());
    }
    Ok(locked)
}

fn save_project_to_path_with_expected_content(
    document: &ProjectDocument,
    final_path: &Path,
    mode: ProjectWriteMode,
    expected_content: Option<&[u8]>,
) -> Result<Vec<u8>, String> {
    let dir = final_path
        .parent()
        .ok_or_else(|| "Project file path has no parent directory".to_string())?;
    let temp_path = dir.join(format!(".{}.{}.tmp", document.id, Uuid::new_v4()));
    let json = serialize_project_for_storage(document)?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp_path)
        .map_err(|e| format!("Failed to create temporary project file: {e}"))?;
    let write_result = file.write_all(&json).and_then(|_| file.sync_all());
    drop(file);
    if let Err(error) = write_result {
        let cleanup = fs::remove_file(&temp_path);
        return Err(match cleanup {
            Ok(()) => format!("Project save failed before publish: {error}"),
            Err(clean_error) => format!(
                "Project save failed: {error}; temporary file cleanup failed: {clean_error}"
            ),
        });
    }

    let _locked = match expected_content {
        None => None,
        Some(expected) => match lock_project_for_save(final_path, expected) {
            Ok(handle) => Some(handle),
            Err(error) => {
                let mut message = if error.kind() == io::ErrorKind::WouldBlock {
                    "Project file changed on disk or is being saved; save conflict detected"
                        .to_string()
                } else {
                    format!(
                        "Project file was moved, deleted, or is inaccessible before save: {error}"
                    )
                };
                if let Err(clean_error) = fs::remove_file(&temp_path) {
                    message.push_str(&format!("; temporary file cleanup failed: {clean_error}"));
                }
                return Err(message);
            }
        },
    };

    // Uncooperative external writers can still rename the path.
    let publish_result = match mode {
        ProjectWriteMode::Replace => publish_temp_file(&temp_path, final_path),
        ProjectWriteMode::CreateNew => publish_new_temp_file(&temp_path, final_path),
        ProjectWriteMode::ReplaceExisting => replace_existing_temp_file(&temp_path, final_path),
    };
    if let Err(error) = publish_result {
        let cleanup = fs::remove_file(&temp_path);
        return Err(match cleanup {
            Ok(()) => format!("Could not publish project; previous file was preserved: {error}"),
            Err(clean_error) => format!(
                "Could not publish project: {error}; temporary file cleanup failed: {clean_error}"
            ),
        });
    }
    Ok(json)
}

fn serialize_project_for_storage(document: &ProjectDocument) -> Result<Vec<u8>, String> {
    validate_document(document)?;
    let mut persistent =
        serde_json::to_value(document).map_err(|e| format!("Project serialization failed: {e}"))?;
    if let Some(media) = persistent.get_mut("media").and_then(Value::as_array_mut) {
        for reference in media {
            if let Some(fields) = reference.as_object_mut() {
                fields.remove("missing");
            }
        }
    }
    let bytes = serde_json::to_vec_pretty(&persistent)
        .map_err(|e| format!("Project serialization failed: {e}"))?;
    if bytes.len() as u64 > MAX_PROJECT_BYTES {
        return Err(size_limit_error(MAX_PROJECT_BYTES).to_string());
    }
    Ok(bytes)
}

fn recovery_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    store_path::dir(app, "data").map(|path| path.join("recovery"))
}

fn recovery_snapshot_file(dir: &Path, recovery_id: &str) -> Result<PathBuf, String> {
    if recovery_id.is_empty()
        || recovery_id.len() > 40
        || !recovery_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    {
        return Err("Invalid recovery identifier".into());
    }
    Ok(dir.join(format!("{recovery_id}.amvrecovery")))
}

fn recovery_identity_hash(identity: &str) -> u64 {
    // Stable FNV-1a is used only to choose a local filename. The full identity
    // is always checked in the snapshot, so a hash collision cannot merge projects.
    identity
        .as_bytes()
        .iter()
        .fold(0xcbf29ce484222325, |hash, byte| {
            (hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3)
        })
}

fn recovery_identity(snapshot: &RecoverySnapshot) -> String {
    match &snapshot.source_path {
        Some(path) => format!("path:{}", normalized_path_key(path)),
        None => format!("free:{}", snapshot.project_id.to_ascii_lowercase()),
    }
}

fn read_recovery_snapshot(path: &Path) -> Result<RecoverySnapshot, String> {
    let bytes = read_limited_file(path, MAX_RECOVERY_SNAPSHOT_BYTES)
        .map_err(|error| format!("Could not read recovery snapshot: {error}"))?;
    let mut snapshot: RecoverySnapshot = serde_json::from_slice(&bytes)
        .map_err(|error| format!("Recovery snapshot is corrupt: {error}"))?;
    drop(bytes);
    recovery_snapshot_file(Path::new(""), &snapshot.recovery_id)?;
    match snapshot.format_version {
        1 if snapshot.baseline.is_none() => {
            if let Some(base) = snapshot.base_content.take() {
                let saved = decode_project(&base)
                    .map_err(|error| format!("Recovery baseline is invalid: {error}"))?;
                if saved.id != snapshot.project_id {
                    return Err("Recovery baseline belongs to a different project".into());
                }
                snapshot.baseline = Some(RecoveryBaseline::new(base.as_bytes(), &saved));
            }
            snapshot.format_version = RECOVERY_FORMAT_VERSION;
        }
        RECOVERY_FORMAT_VERSION if snapshot.base_content.is_none() => {}
        _ => return Err("Unsupported recovery snapshot version".into()),
    }
    if snapshot.project_id != snapshot.project.id {
        return Err("Recovery project identifier is inconsistent".into());
    }
    if let Some(source_path) = &snapshot.source_path {
        if !source_path.is_absolute() {
            return Err("Recovery source path is not absolute".into());
        }
        validate_project_extension(source_path)?;
        if source_path.exists()
            && normalized_path_key(&canonical_existing_project_path(source_path)?)
                != normalized_path_key(source_path)
        {
            return Err("Recovery source path is no longer canonical".into());
        }
    }
    validate_document(&snapshot.project)?;
    if snapshot.source_path.is_some() != snapshot.baseline.is_some() {
        return Err("Recovery source path and saved baseline are inconsistent".into());
    }
    Ok(snapshot)
}

fn find_recovery_snapshot_file(dir: &Path, recovery_id: &str) -> Result<PathBuf, String> {
    let path = recovery_snapshot_file(dir, recovery_id)?;
    if !path.is_file() {
        return Err("Recovery snapshot no longer exists".into());
    }
    Ok(path)
}

fn recover_interrupted_recovery_writes(dir: &Path) -> Vec<String> {
    let mut warnings = Vec::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return warnings;
    };
    for entry in entries.flatten() {
        let artifact = entry.path();
        let is_recovery_temp = artifact
            .extension()
            .is_some_and(|extension| extension == "tmp")
            && artifact
                .file_name()
                .is_some_and(|name| name.to_string_lossy().starts_with(".recovery-"));
        let is_recovery_backup = artifact
            .extension()
            .is_some_and(|extension| extension == "bak")
            && artifact
                .file_name()
                .is_some_and(|name| name.to_string_lossy().contains(".amvrecovery."));
        if !is_recovery_temp && !is_recovery_backup {
            continue;
        }
        let snapshot = match read_recovery_snapshot(&artifact) {
            Ok(snapshot) => snapshot,
            Err(error) => {
                // A size limit or read error does not prove that the data is lost.
                warnings.push(format!(
                    "Un fichier de récupération n’a pas pu être validé et a été conservé. {error}"
                ));
                continue;
            }
        };
        let destination = match recovery_snapshot_file(dir, &snapshot.recovery_id) {
            Ok(path) => path,
            Err(error) => {
                warnings.push(error);
                continue;
            }
        };
        let should_publish = match destination.try_exists() {
            Ok(false) => true,
            Ok(true) => match read_recovery_snapshot(&destination) {
                Ok(existing)
                    if recovery_identity(&existing) == recovery_identity(&snapshot)
                        && existing.recovery_id == snapshot.recovery_id
                        && existing.project_id == snapshot.project_id
                        && existing.baseline == snapshot.baseline =>
                {
                    if snapshot.captured_at > existing.captured_at {
                        true
                    } else if recovery_documents_match(&snapshot.project, &existing.project) {
                        false
                    } else {
                        warnings
                            .push("Une version de récupération distincte a été conservée.".into());
                        continue;
                    }
                }
                _ => {
                    warnings
                        .push("Deux fichiers de récupération en conflit ont été conservés.".into());
                    continue;
                }
            },
            Err(error) => {
                warnings.push(format!(
                    "La destination de récupération n’a pas pu être vérifiée. {error}"
                ));
                continue;
            }
        };
        if should_publish {
            if let Err(error) = publish_temp_file(&artifact, &destination) {
                warnings.push(format!(
                    "A completed recovery write could not be restored: {error}"
                ));
            }
        } else if let Err(error) = fs::remove_file(&artifact) {
            warnings.push(format!(
                "An obsolete recovery temporary file could not be removed: {error}"
            ));
        }
    }
    warnings
}

fn write_recovery_snapshot_to_dir(
    dir: &Path,
    mut snapshot: RecoverySnapshot,
    session_id: Option<&str>,
) -> Result<RecoverySnapshotResponse, String> {
    fs::create_dir_all(dir)
        .map_err(|error| format!("Could not create recovery directory: {error}"))?;
    let _ = recover_interrupted_recovery_writes(dir);
    snapshot.captured_at = now_millis()?;
    let identity = recovery_identity(&snapshot);
    // Opening the original after choosing "Later" must never overwrite that
    // other session's draft. Restoration passes its explicit recovery ID.
    let hash = match session_id {
        Some(session) => recovery_identity_hash(&format!("{identity}:{session}")),
        None => recovery_identity_hash(&identity),
    };
    let mut destination = None;
    for suffix in 0..1000_u32 {
        let recovery_id = if suffix == 0 {
            format!("recovery-{hash:016x}")
        } else {
            format!("recovery-{hash:016x}-{suffix}")
        };
        let candidate = recovery_snapshot_file(dir, &recovery_id)?;
        if !candidate.exists() {
            snapshot.recovery_id = recovery_id;
            destination = Some(candidate);
            break;
        }
        if let Ok(existing) = read_recovery_snapshot(&candidate)
            && existing.recovery_id == recovery_id
            && recovery_identity(&existing) == identity
            && existing.project_id == snapshot.project_id
            && existing.baseline == snapshot.baseline
        {
            if recovery_documents_match(&existing.project, &snapshot.project) {
                return Ok(RecoverySnapshotResponse {
                    recovery_id: existing.recovery_id,
                    captured_at: existing.captured_at,
                });
            }
            snapshot.captured_at = snapshot
                .captured_at
                .max(existing.captured_at.saturating_add(1));
            snapshot.recovery_id = recovery_id;
            destination = Some(candidate);
            break;
        }
        // Corrupt records and improbable hash collisions are preserved intact.
    }
    let destination =
        destination.ok_or_else(|| "Could not allocate a recovery snapshot".to_string())?;
    publish_recovery_snapshot(dir, &destination, snapshot)
}

fn publish_recovery_snapshot(
    dir: &Path,
    destination: &Path,
    snapshot: RecoverySnapshot,
) -> Result<RecoverySnapshotResponse, String> {
    let bytes = serde_json::to_vec(&snapshot)
        .map_err(|error| format!("Could not serialize recovery snapshot: {error}"))?;
    if bytes.len() as u64 > MAX_RECOVERY_SNAPSHOT_BYTES {
        return Err("Recovery snapshot is too large; the project was not changed".into());
    }

    let mut total_bytes = 0_u64;
    let mut count = 0_usize;
    for entry in
        fs::read_dir(dir).map_err(|error| format!("Could not inspect recovery storage: {error}"))?
    {
        let entry =
            entry.map_err(|error| format!("Could not inspect recovery storage: {error}"))?;
        if entry
            .path()
            .extension()
            .is_some_and(|extension| extension == "amvrecovery")
        {
            count += 1;
            let metadata = entry
                .metadata()
                .map_err(|error| format!("Could not inspect recovery storage: {error}"))?;
            total_bytes = total_bytes.saturating_add(metadata.len());
        }
    }
    let previous_size = destination
        .metadata()
        .map(|metadata| metadata.len())
        .unwrap_or(0);
    if previous_size == 0 && count >= MAX_RECOVERY_SNAPSHOTS {
        return Err("Recovery storage is full. Review or remove an older recovery first.".into());
    }
    if total_bytes
        .saturating_sub(previous_size)
        .saturating_add(bytes.len() as u64)
        > MAX_RECOVERY_STORAGE_BYTES
    {
        return Err("Recovery storage limit reached. No existing recovery was removed.".into());
    }

    let temp = dir.join(format!(".{}.{}.tmp", snapshot.recovery_id, Uuid::new_v4()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|error| format!("Could not create temporary recovery file: {error}"))?;
    let write_result = file.write_all(&bytes).and_then(|_| file.sync_all());
    drop(file);
    if let Err(error) = write_result {
        let _ = fs::remove_file(&temp);
        return Err(format!("Could not write recovery snapshot: {error}"));
    }
    if let Err(error) = publish_temp_file(&temp, destination) {
        let _ = fs::remove_file(&temp);
        return Err(format!(
            "Could not publish recovery snapshot; previous recovery was preserved: {error}"
        ));
    }
    Ok(RecoverySnapshotResponse {
        recovery_id: snapshot.recovery_id,
        captured_at: snapshot.captured_at,
    })
}

fn list_recovery_snapshots_in_dir(dir: &Path) -> RecoveryListResponse {
    let mut response = RecoveryListResponse {
        snapshots: Vec::new(),
        warnings: Vec::new(),
    };
    response
        .warnings
        .extend(recover_interrupted_recovery_writes(dir));
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return response,
        Err(error) => {
            response
                .warnings
                .push(format!("Recovery storage is unavailable: {error}"));
            return response;
        }
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path
            .extension()
            .is_none_or(|extension| extension != "amvrecovery")
        {
            continue;
        }
        let snapshot = match read_recovery_snapshot(&path) {
            Ok(snapshot)
                if recovery_snapshot_file(dir, &snapshot.recovery_id).is_ok_and(|p| p == path) =>
            {
                snapshot
            }
            Ok(_) => {
                response
                    .warnings
                    .push("One recovery snapshot could not be read: identifier mismatch".into());
                continue;
            }
            Err(error) => {
                response
                    .warnings
                    .push(format!("One recovery snapshot could not be read: {error}"));
                continue;
            }
        };
        let (source_state, last_saved_at) = match (&snapshot.source_path, &snapshot.baseline) {
            (Some(source_path), Some(base)) if source_path.is_file() => {
                let saved = base.matching_source(source_path, &snapshot.project_id);
                if saved.as_ref().is_some_and(|(_, document)| {
                    recovery_documents_match(&snapshot.project, document)
                }) {
                    // The normal project already contains this exact montage; it
                    // is safe to hide the redundant backup without deleting it.
                    continue;
                }
                let state = if saved.is_some() {
                    "unchanged"
                } else {
                    "changed"
                };
                (state.to_string(), Some(base.modified_at))
            }
            (Some(_), _) => ("missing".to_string(), None),
            _ => ("unsaved".to_string(), None),
        };
        response.snapshots.push(RecoverySnapshotSummary {
            recovery_id: snapshot.recovery_id,
            project_id: snapshot.project_id,
            project_name: snapshot.project.name,
            captured_at: snapshot.captured_at,
            last_saved_at,
            source_path: snapshot
                .source_path
                .map(|path| path.to_string_lossy().into_owned()),
            source_state,
        });
    }
    response
        .snapshots
        .sort_by_key(|snapshot| std::cmp::Reverse(snapshot.captured_at));
    response
}

fn recovery_documents_match(left: &ProjectDocument, right: &ProjectDocument) -> bool {
    left.name == right.name && recovery_content_matches_ignoring_name(left, right)
}

fn recovery_content_matches_ignoring_name(left: &ProjectDocument, right: &ProjectDocument) -> bool {
    // The usual edit changes the timeline. Reject it before cloning all clips
    // just to normalize fields unrelated to the timeline.
    if left.id != right.id || left.timeline != right.timeline {
        return false;
    }
    // Both documents have already passed validation. Compare their complete
    // typed contents, normalizing only save metadata and runtime availability.
    // Derived equality includes future fields without maintaining a field list.
    let mut comparable = left.clone();
    comparable.modified_at = right.modified_at;
    comparable.name.clone_from(&right.name);
    for (media, reference) in comparable.media.iter_mut().zip(&right.media) {
        media.missing = reference.missing;
    }
    comparable == *right
}

fn remove_recovery_snapshot_file(
    dir: &Path,
    recovery_id: &str,
    expected_captured_at: Option<i64>,
) -> Result<(), String> {
    let path = recovery_snapshot_file(dir, recovery_id)?;
    if let Some(expected) = expected_captured_at {
        // Undo is automatic. Never discard an intervening write or another
        // copy, even if the filename still matches our last successful save.
        if !path.try_exists().map_err(|error| error.to_string())? {
            return Ok(());
        }
        let current = read_recovery_snapshot(&path)?;
        if current.recovery_id != recovery_id || current.captured_at != expected {
            return Ok(());
        }
    } else if !path.is_file() {
        return Err("Recovery snapshot no longer exists".into());
    }
    fs::remove_file(path).map_err(|error| format!("Could not remove recovery snapshot: {error}"))
}

fn save_recovery_snapshot(
    sessions: &ProjectSessions,
    dir: &Path,
    session_id: Option<&str>,
    recovery_id: Option<&str>,
    mut document: ProjectDocument,
) -> Result<Option<RecoverySnapshotResponse>, String> {
    let _save_guard = sessions
        .save_lock
        .lock()
        .map_err(|_| "Project save lock is unavailable".to_string())?;
    validate_document(&document)?;
    let existing = match recovery_id {
        Some(id) => {
            let _ = recover_interrupted_recovery_writes(dir);
            let file = find_recovery_snapshot_file(dir, id)?;
            let snapshot = read_recovery_snapshot(&file)?;
            if snapshot.recovery_id != id || snapshot.project_id != document.id {
                return Err("Recovery document identifier does not match its snapshot".into());
            }
            Some(snapshot)
        }
        None => None,
    };

    let saved = if let Some(id) = session_id {
        let sessions = sessions
            .sessions
            .lock()
            .map_err(|_| "Project session registry is unavailable".to_string())?;
        let session = sessions
            .get(id)
            .ok_or_else(|| "Unknown project session for recovery snapshot".to_string())?;
        if session.project_id != document.id {
            return Err("Recovery document identifier does not match its session".into());
        }
        // A registered draft has media permissions but no file or baseline.
        (!session.path.as_os_str().is_empty())
            .then(|| (session.path.clone(), session.last_saved_content.clone()))
    } else {
        None
    };
    let (source_path, baseline) = if let Some((path, bytes)) = saved {
        let saved_document = decode_project_content(&bytes)
            .map_err(|error| format!("Project session baseline is invalid: {error}"))?;
        let baseline = RecoveryBaseline::new(&bytes, &saved_document);
        if let Some(previous) = &existing {
            if previous
                .source_path
                .as_ref()
                .is_none_or(|source| normalized_path_key(source) != normalized_path_key(&path))
            {
                return Err("Recovery snapshot belongs to a different project location".into());
            }
            if previous.baseline.as_ref() != Some(&baseline) {
                return Err("Recovery snapshot belongs to a different saved version".into());
            }
        }
        if recovery_documents_match(&document, &saved_document) {
            return Ok(None);
        }
        (Some(path), Some(baseline))
    } else if let Some(previous) = &existing {
        (previous.source_path.clone(), previous.baseline.clone())
    } else {
        (None, None)
    };

    if let Some(previous) = &existing
        && recovery_documents_match(&previous.project, &document)
    {
        return Ok(Some(RecoverySnapshotResponse {
            recovery_id: previous.recovery_id.clone(),
            captured_at: previous.captured_at,
        }));
    }

    for media in &mut document.media {
        media.missing = false;
    }
    // Measure the typed document without building and re-parsing a second
    // generic JSON tree. Runtime media flags make this an upper bound; check
    // the precise on-disk representation only near the size limit.
    let bound = serde_json::to_vec_pretty(&document)
        .map_err(|error| format!("Could not serialize recovery snapshot: {error}"))?
        .len();
    if bound as u64 > MAX_PROJECT_BYTES {
        serialize_project_for_storage(&document)?;
    }
    let mut snapshot = RecoverySnapshot {
        format_version: RECOVERY_FORMAT_VERSION,
        recovery_id: recovery_id.unwrap_or_default().into(),
        project_id: document.id.clone(),
        project: document,
        source_path,
        base_content: None,
        baseline,
        captured_at: now_millis()?,
    };
    let response = if let Some(previous) = existing {
        snapshot.captured_at = snapshot
            .captured_at
            .max(previous.captured_at.saturating_add(1));
        let path = recovery_snapshot_file(dir, &previous.recovery_id)?;
        drop(previous);
        publish_recovery_snapshot(dir, &path, snapshot)?
    } else {
        write_recovery_snapshot_to_dir(dir, snapshot, session_id)?
    };
    Ok(Some(response))
}

fn clear_matching_recovery_after_save(
    dir: &Path,
    document: &ProjectDocument,
    saved_path: Option<&Path>,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path
            .extension()
            .is_none_or(|extension| extension != "amvrecovery")
        {
            continue;
        }
        let Ok(snapshot) = read_recovery_snapshot(&path) else {
            continue;
        };
        let matches_saved = if snapshot.source_path.is_none() && saved_path.is_some() {
            recovery_content_matches_ignoring_name(&snapshot.project, document)
        } else {
            recovery_documents_match(&snapshot.project, document)
        };
        if snapshot.project_id != document.id || !matches_saved {
            continue;
        }
        let same_location = match (&snapshot.source_path, saved_path) {
            (Some(source), Some(saved)) => {
                normalized_path_key(source) == normalized_path_key(saved)
            }
            (None, Some(_)) => snapshot.baseline.is_none(),
            _ => false,
        };
        if same_location && let Err(error) = fs::remove_file(path) {
            eprintln!(
                "Warning: saved project, but could not remove redundant recovery snapshot: {error}"
            );
        }
    }
}

fn clear_recovery_id_after_save(dir: &Path, recovery_id: &str, document: &ProjectDocument) {
    let Ok(path) = find_recovery_snapshot_file(dir, recovery_id) else {
        return;
    };
    let Ok(mut snapshot) = read_recovery_snapshot(&path) else {
        return;
    };
    let matches = recovery_content_matches_ignoring_name(&snapshot.project, document);
    if !matches && let Some(source) = &snapshot.source_path {
        absolutize_project_media(&mut snapshot.project, source);
    }
    if snapshot.project_id == document.id
        && (matches || recovery_content_matches_ignoring_name(&snapshot.project, document))
        && let Err(error) = fs::remove_file(path)
    {
        eprintln!(
            "Warning: saved recovered project, but could not remove its recovery copy: {error}"
        );
    }
}

fn restore_recovery_snapshot(
    sessions: &ProjectSessions,
    dir: &Path,
    recovery_id: &str,
) -> Result<RecoveryRestoreResponse, String> {
    let _save_guard = sessions
        .save_lock
        .lock()
        .map_err(|_| "Project save lock is unavailable".to_string())?;
    let path = find_recovery_snapshot_file(dir, recovery_id)?;
    let snapshot = read_recovery_snapshot(&path)?;
    if snapshot.recovery_id != recovery_id {
        return Err("Recovery identifier does not match the stored snapshot".into());
    }
    let mut document = snapshot.project;
    let mut session_id = None;
    let mut result_path = None;
    let mut source_changed = false;
    if let (Some(source_path), Some(baseline)) = (&snapshot.source_path, &snapshot.baseline) {
        // Reattach to the exact bytes just checked, never a second read or a
        // migration. Subsequent in-place saves still compare the original bytes.
        if let Some((bytes, saved)) = baseline.matching_source(source_path, &snapshot.project_id) {
            let opened =
                register_decoded_project_session(sessions, source_path.clone(), bytes, saved)?;
            session_id = Some(opened.session_id);
            result_path = Some(opened.path);
        } else {
            source_changed = true;
            absolutize_project_media(&mut document, source_path);
        }
    }
    for media in &mut document.media {
        media.missing = true;
    }
    Ok(RecoveryRestoreResponse {
        recovery_id: snapshot.recovery_id,
        document,
        session_id,
        path: result_path,
        source_changed,
    })
}

fn decode_project_content(content: &[u8]) -> Result<ProjectDocument, String> {
    decode_project_content_with_version(content).map(|(document, _)| document)
}

fn decode_project_content_with_version(content: &[u8]) -> Result<(ProjectDocument, u64), String> {
    let json = std::str::from_utf8(content)
        .map_err(|error| format!("Project file is not valid UTF-8: {error}"))?;
    decode_project_with_version(json)
}

fn resolve_media_path(media_path: &str, project_path: &Path) -> PathBuf {
    let media_path = Path::new(media_path);
    if media_path.is_absolute() {
        media_path.to_path_buf()
    } else {
        project_path
            .parent()
            .unwrap_or_else(|| Path::new(""))
            .join(media_path)
    }
}

fn absolutize_project_media(document: &mut ProjectDocument, project_path: &Path) {
    let resolve = |path: &mut String| {
        if !path.is_empty() && !Path::new(path).is_absolute() {
            *path = resolve_media_path(path, project_path)
                .to_string_lossy()
                .into_owned();
        }
    };
    for media in &mut document.media {
        resolve(&mut media.path);
    }
    if let Some(sources) = &mut document.studio_sources {
        for path in sources {
            resolve(path);
        }
    }
    if let Some(direction) = &mut document.studio_direction {
        resolve(&mut direction.music);
    }
}

fn update_media_missing(document: &mut ProjectDocument, project_path: &Path) {
    for media in &mut document.media {
        let path = resolve_media_path(&media.path, project_path);
        media.missing = !canonical_local_media_path(&path).is_ok_and(|path| path.is_file());
    }
}

fn project_media_paths(document: &ProjectDocument, project_path: &Path) -> HashSet<PathBuf> {
    document
        .media
        .iter()
        .map(|media| media.path.as_str())
        .chain(document.studio_sources.iter().flatten().map(String::as_str))
        .chain(
            document
                .studio_direction
                .iter()
                .map(|direction| direction.music.as_str()),
        )
        .filter(|path| !path.is_empty())
        .map(|path| resolve_media_path(path, project_path))
        .collect()
}

fn refresh_approved_media(
    document: &mut ProjectDocument,
    project_path: &Path,
    approved: &HashSet<PathBuf>,
) {
    if approved.is_empty() {
        for media in &mut document.media {
            media.missing = true;
        }
        return;
    }
    let check = |items: &mut [MediaReference]| {
        for media in items {
            let path = resolve_media_path(&media.path, project_path);
            media.missing = !approved.contains(&path)
                || !canonical_local_media_path(&path).is_ok_and(|path| path.is_file());
        }
    };
    // Keep every path and junction check, but overlap independent disk waits.
    // Use this worker for the first batch and at most three additional threads.
    let count = document.media.len();
    if count < 32 {
        return check(&mut document.media);
    }
    let batch = count.div_ceil(4);
    let (first, rest) = document.media.split_at_mut(batch);
    std::thread::scope(|scope| {
        for chunk in rest.chunks_mut(batch) {
            scope.spawn(move || check(chunk));
        }
        check(first);
    });
}

fn media_approval_file(app: &tauri::AppHandle, project: &Path) -> Result<PathBuf, String> {
    use sha2::{Digest, Sha256};
    let key = serde_json::to_vec(project).map_err(|error| error.to_string())?;
    Ok(store_path::dir(app, "config")?
        .join("media-approvals-v1")
        .join(format!("{:x}", Sha256::digest(key))))
}

fn media_approval_fingerprint(
    document: &ProjectDocument,
    project: &Path,
) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let mut paths: Vec<_> = project_media_paths(document, project).into_iter().collect();
    paths.sort_unstable();
    let key =
        serde_json::to_vec(&(project, &document.id, paths)).map_err(|error| error.to_string())?;
    Ok(format!("{:x}", Sha256::digest(key)))
}

fn remember_media_approval(
    app: &tauri::AppHandle,
    document: &ProjectDocument,
    project: &Path,
) -> Result<(), String> {
    let file = media_approval_file(app, project)?;
    fs::create_dir_all(file.parent().ok_or("mediaPreviewDenied")?).map_err(|e| e.to_string())?;
    write_atomic_bytes(
        &file,
        media_approval_fingerprint(document, project)?.as_bytes(),
    )
}

fn has_media_approval(app: &tauri::AppHandle, document: &ProjectDocument, project: &Path) -> bool {
    let Ok(fingerprint) = media_approval_fingerprint(document, project) else {
        return false;
    };
    media_approval_file(app, project)
        .ok()
        .and_then(|path| read_limited_file(&path, 64).ok())
        .is_some_and(|content| content == fingerprint.as_bytes())
}

fn confirm_project_media(app: &tauri::AppHandle, french: bool) -> bool {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
    let (message, allow, decline) = match french {
        true => (
            "Autoriser les références médias de ce projet ? Certains chemins peuvent accéder à un emplacement réseau.",
            "Autoriser les médias",
            "Ouvrir sans les médias",
        ),
        false => (
            "Allow this project's media references? Some paths may access a network location.",
            "Allow media",
            "Open without media",
        ),
    };
    app.dialog()
        .message(message)
        .buttons(MessageDialogButtons::OkCancelCustom(
            allow.into(),
            decline.into(),
        ))
        .blocking_show()
}

fn authorize_opened_media(
    app: &tauri::AppHandle,
    response: &mut ProjectSessionResponse,
    french: bool,
) -> Result<(), String> {
    let path = Path::new(&response.path);
    let paths = project_media_paths(&response.document, path);
    if paths.is_empty() {
        return Ok(());
    }
    if !has_media_approval(app, &response.document, path) {
        if !confirm_project_media(app, french) {
            return Ok(());
        }
        if !path.as_os_str().is_empty()
            && let Err(error) = remember_media_approval(app, &response.document, path)
        {
            eprintln!("Could not remember media approval: {error}");
        }
    }
    let sessions = app.state::<ProjectSessions>();
    apply_media_approval(&sessions, response, paths)
}

fn apply_media_approval(
    sessions: &ProjectSessions,
    response: &mut ProjectSessionResponse,
    paths: HashSet<PathBuf>,
) -> Result<(), String> {
    let mut active = sessions.sessions.lock().map_err(|e| e.to_string())?;
    active
        .get_mut(&response.session_id)
        .ok_or("mediaPreviewDenied")?
        .media_paths = paths.clone();
    drop(active);
    refresh_approved_media(&mut response.document, Path::new(&response.path), &paths);
    Ok(())
}

fn canonical_local_media_path(path: &Path) -> io::Result<PathBuf> {
    #[cfg(windows)]
    let path = windows_local_media_path(path, 32)?;
    fs::canonicalize(path)
}

#[cfg(windows)]
fn windows_media_drive(parts: &mut std::path::Components<'_>) -> Option<u8> {
    use std::path::{Component, Prefix};

    let Component::Prefix(prefix) = parts.next()? else {
        return None;
    };
    match (prefix.kind(), parts.next()) {
        (Prefix::Disk(drive) | Prefix::VerbatimDisk(drive), Some(Component::RootDir)) => {
            Some(drive)
        }
        _ => None,
    }
}

#[cfg(windows)]
fn windows_local_media_path(path: &Path, links_left: u8) -> io::Result<PathBuf> {
    use std::{os::windows::fs::MetadataExt, path::Component};
    use windows::{Win32::Storage::FileSystem::GetDriveTypeW, core::PCWSTR};

    let denied = || io::Error::from(io::ErrorKind::PermissionDenied);
    let mut parts = path.components();
    let drive = windows_media_drive(&mut parts).ok_or_else(denied)?;
    let root = [u16::from(drive), u16::from(b':'), u16::from(b'\\'), 0];
    // GetDriveTypeW classifies the drive root without opening the media path.
    if !matches!(
        unsafe { GetDriveTypeW(PCWSTR(root.as_ptr())) },
        2 | 3 | 5 | 6
    ) {
        return Err(denied());
    }

    let mut resolved = path.ancestors().last().ok_or_else(denied)?.to_path_buf();
    while let Some(part) = parts.next() {
        match part {
            Component::ParentDir => {
                resolved.pop();
            }
            Component::CurDir => {}
            Component::Normal(name) => {
                resolved.push(name);
                // Inspect reparse points without following them, including directory junctions.
                const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
                let metadata = fs::symlink_metadata(&resolved)?;
                if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                    if links_left == 0 {
                        return Err(denied());
                    }
                    let target = fs::read_link(&resolved)?;
                    resolved.pop();
                    let mut target = resolved.join(target);
                    if !parts.as_path().as_os_str().is_empty() {
                        target.push(parts.as_path());
                    }
                    return windows_local_media_path(&target, links_left - 1);
                }
            }
            _ => return Err(denied()),
        }
    }
    Ok(resolved)
}

fn migrate_project_content_if_needed(
    path: &Path,
    source_content: Vec<u8>,
) -> Result<(ProjectDocument, Vec<u8>), String> {
    let (mut document, version) = decode_project_content_with_version(&source_content)?;
    let saved_content = if version == u64::from(SCHEMA_VERSION) {
        source_content
    } else {
        persist_legacy_migration(path, &source_content, &mut document)?
    };
    Ok((document, saved_content))
}

fn persist_legacy_migration(
    path: &Path,
    source_content: &[u8],
    document: &mut ProjectDocument,
) -> Result<Vec<u8>, String> {
    for media in &mut document.media {
        media.missing = false;
    }
    save_project_to_path_if_unchanged(document, path, source_content)
}

fn create_project_file(
    sessions: &ProjectSessions,
    path: &Path,
    request: CreateRequest,
) -> Result<ProjectSessionResponse, String> {
    let _save_guard = sessions
        .save_lock
        .lock()
        .map_err(|_| "Project session save lock is unavailable".to_string())?;
    let canonical_path = canonical_new_project_path(path)?;
    let document = new_project_document(request)?;
    let expected_content = serialize_project_for_storage(&document)?;
    save_project_to_path(&document, &canonical_path, ProjectWriteMode::CreateNew)?;
    let canonical_path = canonical_existing_project_path(&canonical_path)?;
    let saved_content = read_project_file(&canonical_path).map_err(|error| {
        format!("Could not read project to establish its session version: {error}")
    })?;
    register_created_project_session(sessions, canonical_path, &expected_content, saved_content)
}

fn create_project_from_document_file(
    sessions: &ProjectSessions,
    path: &Path,
    mut document: ProjectDocument,
    source_session_id: Option<&str>,
) -> Result<ProjectSessionResponse, String> {
    let _save_guard = sessions
        .save_lock
        .lock()
        .map_err(|_| "Project session save lock is unavailable".to_string())?;
    let canonical_path = canonical_new_project_path(path)?;
    if let Some(session_id) = source_session_id {
        let registry = sessions.sessions.lock().map_err(|e| e.to_string())?;
        let source = registry
            .get(session_id)
            .filter(|session| session.project_id == document.id)
            .ok_or("Unknown project session")?;
        if source.path.parent() != canonical_path.parent() {
            absolutize_project_media(&mut document, &source.path);
        }
    }
    document.name = canonical_path
        .file_stem()
        .and_then(|name| name.to_str())
        .ok_or_else(|| "Project file name is invalid".to_string())?
        .to_string();
    document.modified_at = now_millis()?;
    for media in &mut document.media {
        media.missing = false;
    }
    validate_document(&document)?;
    let expected_content = serialize_project_for_storage(&document)?;
    save_project_to_path(&document, &canonical_path, ProjectWriteMode::CreateNew)?;
    let canonical_path = canonical_existing_project_path(&canonical_path)?;
    let saved_content = read_project_file(&canonical_path).map_err(|error| {
        format!("Could not read project to establish its session version: {error}")
    })?;
    register_created_project_session(sessions, canonical_path, &expected_content, saved_content)
}

fn open_project_file(
    sessions: &ProjectSessions,
    path: &Path,
) -> Result<ProjectSessionResponse, String> {
    let _save_guard = sessions
        .save_lock
        .lock()
        .map_err(|_| "Project session save lock is unavailable".to_string())?;
    let canonical_path = canonical_existing_project_path(path)?;
    let source_content =
        read_project_file(&canonical_path).map_err(|e| format!("Could not read project: {e}"))?;
    let (document, saved_content) =
        migrate_project_content_if_needed(&canonical_path, source_content)?;
    register_decoded_project_session(sessions, canonical_path, saved_content, document)
}

fn save_session_and_finish(
    sessions: &ProjectSessions,
    session_id: &str,
    mut document: ProjectDocument,
    finish: impl FnOnce(&ProjectSessionResponse) -> Result<(), String>,
) -> Result<ProjectSessionResponse, String> {
    let _save_guard = sessions
        .save_lock
        .lock()
        .map_err(|_| "Project session save lock is unavailable".to_string())?;
    validate_document(&document)?;
    let session = resolve_project_session(sessions, session_id, &document.id)?;
    let current_content = read_project_file(&session.path).map_err(|error| {
        format!("Could not read the file to check for a save conflict: {error}")
    })?;
    // The session baseline was validated on open or save. Only a different
    // file needs decoding for diagnostics. Recheck the bytes under the file
    // lock immediately before replacement in save_project_to_path_if_unchanged.
    if current_content != session.last_saved_content {
        let current_document = std::str::from_utf8(&current_content)
            .map_err(|error| format!("Project file changed and is no longer valid UTF-8: {error}"))
            .and_then(decode_project)
            .map_err(|error| format!("Project file changed and is no longer valid: {error}"))?;
        if current_document.id != session.project_id {
            return Err("Project file content no longer matches its session".into());
        }
        return Err(
            "Project file changed on disk since this session opened it; save conflict detected"
                .into(),
        );
    }

    document.modified_at = now_millis()?;
    for media in &mut document.media {
        media.missing = false;
    }
    let next_saved_content =
        save_project_to_path_if_unchanged(&document, &session.path, &session.last_saved_content)?;
    refresh_approved_media(&mut document, &session.path, &session.media_paths);

    let mut registry = sessions
        .sessions
        .lock()
        .map_err(|_| "Project session registry is unavailable".to_string())?;
    let registered_session = registry
        .get_mut(session_id)
        .ok_or_else(|| "Unknown project session".to_string())?;
    if registered_session.path != session.path
        || registered_session.project_id != session.project_id
    {
        return Err("Project session changed during save".into());
    }
    registered_session.last_saved_content = next_saved_content;
    drop(registry);

    let response = ProjectSessionResponse {
        session_id: session_id.to_string(),
        path: session.path.to_string_lossy().into_owned(),
        document,
    };
    // Keep recovery cleanup in the same critical section as the write, but
    // let media readers use the registry while the filesystem work finishes.
    finish(&response)?;
    Ok(response)
}

fn projects_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    store_path::dir(app, "projects")
}

fn recent_projects_file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let config_dir = store_path::dir(app, "config")?;
    Ok(config_dir.join("recent-projects.json"))
}

fn read_recent_project_paths(index_path: &Path) -> Result<Vec<PathBuf>, String> {
    let content = match read_limited_file(index_path, MAX_RECENT_INDEX_BYTES) {
        Ok(content) => content,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("Could not read recent projects index: {error}")),
    };
    let index: RecentProjectsIndex = serde_json::from_slice(&content)
        .map_err(|error| format!("Recent projects index is invalid: {error}"))?;
    if index.version != RECENT_PROJECTS_VERSION {
        return Err(format!(
            "Unsupported recent projects index version {}",
            index.version
        ));
    }
    // Apply the same rules as opening a project before probing any path on disk.
    Ok(index
        .paths
        .into_iter()
        .map(PathBuf::from)
        .filter(|path| path.is_absolute() && validate_project_extension(path).is_ok())
        .take(MAX_RECENT_PROJECTS)
        .collect())
}

fn write_atomic_bytes(target_path: &Path, content: &[u8]) -> Result<(), String> {
    let parent = target_path
        .parent()
        .ok_or_else(|| "Recent projects index has no parent directory".to_string())?;
    fs::create_dir_all(parent).map_err(|error| {
        format!("Could not create application configuration directory: {error}")
    })?;
    let temp_path = parent.join(format!(".recent-projects.{}.tmp", Uuid::new_v4()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp_path)
        .map_err(|error| format!("Could not create recent projects temporary file: {error}"))?;
    let result = file.write_all(content).and_then(|_| file.sync_all());
    drop(file);
    if let Err(error) = result {
        let cleanup = fs::remove_file(&temp_path);
        return Err(match cleanup {
            Ok(()) => format!("Could not write recent projects index: {error}"),
            Err(cleanup_error) => format!(
                "Could not write recent projects index: {error}; temporary file cleanup failed: {cleanup_error}"
            ),
        });
    }
    if let Err(error) = publish_temp_file(&temp_path, target_path) {
        let cleanup = fs::remove_file(&temp_path);
        return Err(match cleanup {
            Ok(()) => format!("Could not publish recent projects index: {error}"),
            Err(cleanup_error) => format!(
                "Could not publish recent projects index: {error}; temporary file cleanup failed: {cleanup_error}"
            ),
        });
    }
    Ok(())
}

fn write_recent_project_paths(index_path: &Path, paths: &[PathBuf]) -> Result<(), String> {
    let index = RecentProjectsIndex {
        version: RECENT_PROJECTS_VERSION,
        paths: paths
            .iter()
            .map(|path| path.to_string_lossy().into_owned())
            .collect(),
    };
    let content = serde_json::to_vec_pretty(&index)
        .map_err(|error| format!("Could not serialize recent projects index: {error}"))?;
    write_atomic_bytes(index_path, &content)
}

fn keep_existing_recent_project_paths(paths: Vec<PathBuf>) -> (Vec<PathBuf>, bool) {
    let mut removed_obsolete_entries = false;
    let existing_paths = paths
        .into_iter()
        .filter(|path| match fs::metadata(path) {
            Ok(metadata) if metadata.is_file() => true,
            Ok(_) => {
                removed_obsolete_entries = true;
                false
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                removed_obsolete_entries = true;
                false
            }
            // An inaccessible file may become available again. Keep it in the
            // index; only confirmed missing paths are automatically removed.
            Err(_) => true,
        })
        .collect();
    (existing_paths, removed_obsolete_entries)
}

fn prune_missing_recent_project_paths(index_path: &Path) -> Result<Vec<PathBuf>, String> {
    let paths = read_recent_project_paths(index_path)?;
    let (existing_paths, changed) = keep_existing_recent_project_paths(paths);
    if changed && let Err(error) = write_recent_project_paths(index_path, &existing_paths) {
        // A cleanup failure must not hide valid recent projects from the
        // current listing. The stale entries are still filtered in memory.
        eprintln!("Warning: could not persist recent project cleanup: {error}");
    }
    Ok(existing_paths)
}

fn record_recent_project_at(index_path: &Path, project_path: &Path) -> Result<(), String> {
    let canonical_path = canonical_existing_project_path(project_path)?;
    let previous_paths = match read_recent_project_paths(index_path) {
        Ok(paths) => paths,
        Err(error) => {
            eprintln!("Warning: resetting unreadable recent projects index: {error}");
            Vec::new()
        }
    };
    let (mut paths, _) = keep_existing_recent_project_paths(previous_paths.clone());
    let project_key = path_key(&canonical_path);
    paths.retain(|path| normalized_path_key(path) != project_key);
    paths.insert(0, canonical_path);
    paths.truncate(MAX_RECENT_PROJECTS);
    if paths == previous_paths {
        return Ok(());
    }
    write_recent_project_paths(index_path, &paths)
}

fn remove_recent_project_at(index_path: &Path, project_path: &Path) -> Result<bool, String> {
    validate_project_extension(project_path)?;
    let project_key = normalized_path_key(project_path);
    let paths = read_recent_project_paths(index_path)?;
    let original_len = paths.len();
    let remaining: Vec<PathBuf> = paths
        .into_iter()
        .filter(|path| normalized_path_key(path) != project_key)
        .collect();
    if remaining.len() == original_len {
        return Ok(false);
    }
    write_recent_project_paths(index_path, &remaining)?;
    Ok(true)
}

fn remember_recent_project(
    sessions: &ProjectSessions,
    index_path: &Path,
    project_path: &Path,
) -> Result<(), String> {
    let _guard = sessions
        .recent_projects_lock
        .lock()
        .map_err(|_| "Recent projects lock is unavailable".to_string())?;
    record_recent_project_at(index_path, project_path)
}

fn new_project_document(req: CreateRequest) -> Result<ProjectDocument, String> {
    validate_project_name(&req.name)?;
    validate_params(&req.resolution, req.fps)?;
    let now = now_millis()?;
    Ok(ProjectDocument {
        studio_direction: None,
        studio_sources: None,
        id: Uuid::new_v4().to_string(),
        name: req.name.trim().to_string(),
        resolution: req.resolution,
        fps: req.fps,
        created_at: now,
        modified_at: now,
        schema_version: SCHEMA_VERSION,
        media: Vec::new(),
        timeline: TimelineData::default(),
    })
}

#[tauri::command]
fn create_project_at_path(
    app: tauri::AppHandle,
    path: String,
    req: CreateRequest,
    sessions: State<'_, ProjectSessions>,
) -> Result<ProjectSessionResponse, String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    let response = create_project_file(sessions.inner(), Path::new(&path), req)?;
    match recent_projects_file(&app).and_then(|index_path| {
        remember_recent_project(sessions.inner(), &index_path, Path::new(&response.path))
    }) {
        Ok(()) => {}
        Err(error) => {
            eprintln!("Warning: project was created but could not be added to recents: {error}")
        }
    }
    Ok(response)
}

#[tauri::command]
fn create_project_from_document_at_path(
    app: tauri::AppHandle,
    path: String,
    document: ProjectDocument,
    recovery_id: Option<String>,
    source_session_id: Option<String>,
    sessions: State<'_, ProjectSessions>,
) -> Result<ProjectSessionResponse, String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    let mut response = create_project_from_document_file(
        sessions.inner(),
        Path::new(&path),
        document,
        source_session_id.as_deref(),
    )?;
    if let Some(source_session_id) = source_session_id {
        let paths = sessions
            .sessions
            .lock()
            .map_err(|e| e.to_string())?
            .get(&source_session_id)
            .ok_or("mediaPreviewDenied")?
            .media_paths
            .clone();
        let path = Path::new(&response.path);
        refresh_approved_media(&mut response.document, path, &paths);
        sessions
            .sessions
            .lock()
            .map_err(|e| e.to_string())?
            .get_mut(&response.session_id)
            .ok_or("mediaPreviewDenied")?
            .media_paths = paths;
        remember_approved_project(&app, &response)?;
    }
    if let Ok(dir) = recovery_dir(&app) {
        clear_matching_recovery_after_save(
            &dir,
            &response.document,
            Some(Path::new(&response.path)),
        );
        if let Some(recovery_id) = recovery_id.as_deref() {
            clear_recovery_id_after_save(&dir, recovery_id, &response.document);
        }
    }
    match recent_projects_file(&app).and_then(|index_path| {
        remember_recent_project(sessions.inner(), &index_path, Path::new(&response.path))
    }) {
        Ok(()) => {}
        Err(error) => {
            eprintln!("Warning: project was created but could not be added to recents: {error}")
        }
    }
    Ok(response)
}

#[tauri::command]
async fn open_project_at_path(
    app: tauri::AppHandle,
    path: String,
    locale: Option<String>,
) -> Result<ProjectSessionResponse, String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let sessions = app.state::<ProjectSessions>();
        let mut response = open_project_file(sessions.inner(), Path::new(&path))?;
        authorize_opened_media(&app, &mut response, locale.as_deref() == Some("fr"))?;
        match recent_projects_file(&app).and_then(|index_path| {
            remember_recent_project(sessions.inner(), &index_path, Path::new(&response.path))
        }) {
            Ok(()) => {}
            Err(error) => {
                eprintln!("Warning: project was opened but could not be added to recents: {error}")
            }
        }
        Ok(response)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn save_project_session(
    app: tauri::AppHandle,
    session_id: String,
    document: ProjectDocument,
) -> Result<ProjectSessionResponse, String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let sessions = app.state::<ProjectSessions>();
        let response = save_session_and_finish(sessions.inner(), &session_id, document, |saved| {
            remember_approved_project(&app, saved)?;
            if let Ok(dir) = recovery_dir(&app) {
                clear_matching_recovery_after_save(
                    &dir,
                    &saved.document,
                    Some(Path::new(&saved.path)),
                );
            }
            Ok(())
        })?;
        if let Err(error) = recent_projects_file(&app).and_then(|index_path| {
            remember_recent_project(sessions.inner(), &index_path, Path::new(&response.path))
        }) {
            eprintln!(
                "Warning: project was saved but could not update its recent position: {error}"
            );
        }
        Ok(response)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn remember_approved_project(
    app: &tauri::AppHandle,
    response: &ProjectSessionResponse,
) -> Result<(), String> {
    let path = Path::new(&response.path);
    let references = project_media_paths(&response.document, path);
    let sessions = app.state::<ProjectSessions>();
    let active = sessions.sessions.lock().map_err(|e| e.to_string())?;
    if active
        .get(&response.session_id)
        .is_some_and(|session| references.is_subset(&session.media_paths))
        && let Err(error) = remember_media_approval(app, &response.document, path)
    {
        eprintln!("Could not remember media approval: {error}");
    }
    Ok(())
}

#[tauri::command]
async fn save_project_recovery(
    app: tauri::AppHandle,
    session_id: Option<String>,
    recovery_id: Option<String>,
    document: ProjectDocument,
) -> Result<Option<RecoverySnapshotResponse>, String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let sessions = app.state::<ProjectSessions>();
        save_recovery_snapshot(
            sessions.inner(),
            &recovery_dir(&app)?,
            session_id.as_deref(),
            recovery_id.as_deref(),
            document,
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn list_project_recoveries(app: tauri::AppHandle) -> Result<RecoveryListResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let sessions = app.state::<ProjectSessions>();
        let _save_guard = sessions
            .save_lock
            .lock()
            .map_err(|_| "Project save lock is unavailable".to_string())?;
        Ok(list_recovery_snapshots_in_dir(&recovery_dir(&app)?))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn restore_project_recovery(
    app: tauri::AppHandle,
    recovery_id: String,
    locale: Option<String>,
) -> Result<RecoveryRestoreResponse, String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let sessions = app.state::<ProjectSessions>();
        let mut response =
            restore_recovery_snapshot(sessions.inner(), &recovery_dir(&app)?, &recovery_id)?;
        let mut session = if let Some(session_id) = response.session_id.take() {
            ProjectSessionResponse {
                session_id,
                path: response.path.clone().unwrap_or_default(),
                document: response.document,
            }
        } else {
            register_draft_session(sessions.inner(), response.document)?
        };
        for media in &mut session.document.media {
            media.missing = true;
        }
        authorize_opened_media(&app, &mut session, locale.as_deref() == Some("fr"))?;
        response.document = session.document;
        response.session_id = Some(session.session_id);
        if let Some(path) = &response.path
            && let Ok(index_path) = recent_projects_file(&app)
            && let Err(error) =
                remember_recent_project(sessions.inner(), &index_path, Path::new(path))
        {
            eprintln!("Warning: recovered project could not be added to recents: {error}");
        }
        Ok(response)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn discard_project_recovery(
    app: tauri::AppHandle,
    recovery_id: String,
    expected_captured_at: Option<i64>,
) -> Result<(), String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let sessions = app.state::<ProjectSessions>();
        let _save_guard = sessions
            .save_lock
            .lock()
            .map_err(|_| "Project save lock is unavailable".to_string())?;
        remove_recovery_snapshot_file(&recovery_dir(&app)?, &recovery_id, expected_captured_at)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
fn close_project_session(
    app: tauri::AppHandle,
    session_id: String,
    sessions: State<'_, ProjectSessions>,
    proxies: State<'_, ProxyJobs>,
) -> Result<(), String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    proxies.cancel_session(&session_id);
    let _save_guard = sessions.save_lock.lock().map_err(|e| e.to_string())?;
    let mut active = sessions.sessions.lock().map_err(|e| e.to_string())?;
    let access = active
        .get(&session_id)
        .ok_or("Unknown project session")?
        .proxy_access
        .clone();
    if let Some(server) = app.try_state::<Arc<media_server::MediaServer>>() {
        server.revoke(&session_id);
    }
    active.remove(&session_id);
    drop(active);
    app.state::<local_agent::AgentState>()
        .cancel_project(&session_id);
    app.state::<semantic_search::SemanticJobs>()
        .release_session_frames(&session_id);
    analysis_worker::CUTS.retire();
    analysis_worker::SEMANTIC.retire();
    analysis_worker::TAGGER.retire();
    for path in access {
        let _ = fs::remove_file(path);
    }
    Ok(())
}

#[tauri::command]
fn open_project_folder(
    session_id: String,
    sessions: State<'_, ProjectSessions>,
) -> Result<(), String> {
    let project_path = sessions
        .sessions
        .lock()
        .map_err(|_| "Project session registry is unavailable".to_string())?
        .get(&session_id)
        .map(|session| session.path.clone())
        .ok_or_else(|| "Unknown project session".to_string())?;
    if !project_path.is_file() {
        return Err("Project file was moved, deleted, or is inaccessible".into());
    }
    let canonical_path = fs::canonicalize(&project_path)
        .map_err(|error| format!("Could not resolve project location: {error}"))?;
    if canonical_path != project_path {
        return Err("Project file location changed after it was opened".into());
    }
    open_project_folder_path(&project_path)
}

fn open_project_folder_path(project_path: &Path) -> Result<(), String> {
    let folder = project_path
        .parent()
        .ok_or_else(|| "Project file path has no parent directory".to_string())?;

    #[cfg(windows)]
    {
        let windows_dir = std::env::var_os("WINDIR")
            .ok_or_else(|| "Could not locate Windows Explorer".to_string())?;
        let explorer = PathBuf::from(windows_dir).join("explorer.exe");
        background_command(explorer)
            .arg(folder)
            .spawn()
            .map_err(|error| format!("Could not open the project folder: {error}"))?;
        Ok(())
    }

    #[cfg(target_os = "linux")]
    {
        project_folder_opener(folder)
            .spawn()
            .map_err(|error| format!("Could not open the project folder with xdg-open: {error}"))?;
        Ok(())
    }

    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = folder;
        Err("Opening project folders is currently supported on Windows and Linux only".into())
    }
}

#[cfg(target_os = "linux")]
fn project_folder_opener(folder: &Path) -> Command {
    let mut command = background_command("xdg-open");
    command.arg(folder);
    command
}

#[tauri::command]
fn open_recent_project_folder(path: String) -> Result<(), String> {
    let canonical_path = canonical_existing_project_path(Path::new(&path))?;
    open_project_folder_path(&canonical_path)
}

#[tauri::command]
fn remove_recent_project(
    app: tauri::AppHandle,
    sessions: State<'_, ProjectSessions>,
    path: String,
) -> Result<(), String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    let index_path = recent_projects_file(&app)?;
    let _guard = sessions
        .recent_projects_lock
        .lock()
        .map_err(|_| "Recent projects lock is unavailable".to_string())?;
    remove_recent_project_at(&index_path, Path::new(&path))?;
    Ok(())
}

fn exclusive_project_files(
    project: &Path,
    recoveries: &Path,
    approvals: &Path,
    id: &str,
) -> Vec<PathBuf> {
    let mut files: Vec<_> = fs::read_dir(recoveries)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|file| {
            owned_storage::file_size(file).is_some()
                && read_recovery_snapshot(file).is_ok_and(|snapshot| {
                    snapshot.project_id == id
                        && snapshot.source_path.as_deref() == Some(project)
                        && recovery_snapshot_file(recoveries, &snapshot.recovery_id)
                            .ok()
                            .as_ref()
                            == Some(file)
                })
        })
        .collect();
    if owned_storage::file_size(approvals).is_some() {
        files.push(approvals.to_path_buf());
    }
    files.sort_unstable();
    files
}

#[tauri::command]
async fn trash_recent_project(
    app: tauri::AppHandle,
    path: String,
    locale: String,
) -> Result<bool, String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let path = PathBuf::from(path);
        validate_project_extension(&path)?;
        let recent = recent_projects_file(&app)?;
        let sessions = app.state::<ProjectSessions>();
        let recoveries = recovery_dir(&app)?;
        let approval = media_approval_file(&app, &path)?;
        let plan = || -> Result<_, String> {
            if canonical_local_media_path(&path).ok().as_ref() != Some(&path)
                || !read_recent_project_paths(&recent)?.contains(&path) {
                return Err("storageFileUnavailable".into());
            }
            if sessions.sessions.lock().map_err(|e| e.to_string())?.values().any(|session| session.path == path) {
                return Err("storageProjectOpen".into());
            }
            let project_bytes = read_project_file(&path).map_err(|e| e.to_string())?;
            let project = decode_project_content(&project_bytes)?;
            let exclusive = exclusive_project_files(&path, &recoveries, &approval, &project.id)
                .into_iter().filter_map(|file| {
                    let metadata = fs::symlink_metadata(&file).ok()?;
                    let modified = metadata.modified().ok()?;
                    Some((file, metadata.len(), modified))
                }).collect::<Vec<_>>();
            Ok((project.name, project_bytes, exclusive))
        };
        let first = {
            let _guard = sessions.recent_projects_lock.lock().map_err(|e| e.to_string())?;
            plan()?
        };
        let bytes = first.2.iter().fold(first.1.len() as u64, |sum, (_, size, _)| sum.saturating_add(*size));
        let french = locale == "fr";
        let name = first.0.escape_debug();
        let description = if french {
            format!("Mettre le projet « {name} » et ses récupérations à la corbeille ? Les médias et les analyses partagées sont conservés.")
        } else {
            format!("Move the project “{name}” and its recovery copies to the trash? Media and shared analyses are kept.")
        };
        if !owned_storage::confirm_trash(&app, &description, bytes, french) { return Ok(false); }
        let _save = sessions.save_lock.lock().map_err(|e| e.to_string())?;
        let _recent = sessions.recent_projects_lock.lock().map_err(|e| e.to_string())?;
        if plan()? != first { return Err("storagePlanChanged".into()); }
        owned_storage::trash(&path)?;
        remove_recent_project_at(&recent, &path)?;
        for (file, _, _) in first.2 { owned_storage::trash(&file)?; }
        Ok(true)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn create_project(app: tauri::AppHandle, req: CreateRequest) -> Result<ProjectDocument, String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    let document = new_project_document(req)?;
    save_project_to_dir(&document, &projects_dir(&app)?)?;
    Ok(document)
}

fn save_legacy_project(
    sessions: &ProjectSessions,
    document: &ProjectDocument,
    dir: &Path,
) -> Result<(), String> {
    let _save_guard = sessions
        .save_lock
        .lock()
        .map_err(|_| "Project session save lock is unavailable".to_string())?;
    validate_document(document)?;
    let target_path = project_path(dir, &document.id)?;
    let target_key = normalized_path_key(&target_path);
    let registry = sessions
        .sessions
        .lock()
        .map_err(|_| "Project session registry is unavailable".to_string())?;
    if registry
        .values()
        .any(|session| normalized_path_key(&session.path) == target_key)
    {
        return Err(
            "Legacy save refused because this project is managed by an active project session"
                .into(),
        );
    }
    drop(registry);
    save_project_to_dir(document, dir)
}

#[tauri::command]
async fn list_projects(app: tauri::AppHandle) -> Result<Vec<ProjectSummary>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        list_projects_blocking(&app, &app.state::<ProjectSessions>())
    })
    .await
    .map_err(|error| error.to_string())?
}

fn list_projects_blocking(
    app: &tauri::AppHandle,
    sessions: &ProjectSessions,
) -> Result<Vec<ProjectSummary>, String> {
    let recent_paths = match recent_projects_file(app).and_then(|index_path| {
        let _guard = sessions
            .recent_projects_lock
            .lock()
            .map_err(|_| "Recent projects lock is unavailable".to_string())?;
        prune_missing_recent_project_paths(&index_path)
    }) {
        Ok(paths) => paths,
        Err(error) => {
            eprintln!("Warning: could not load recent project paths: {error}");
            Vec::new()
        }
    };

    let (mut projects, mut project_keys) = list_recent_summaries(recent_paths);
    if projects.len() == MAX_RECENT_PROJECTS {
        return Ok(projects);
    }

    match projects_dir(app).and_then(|dir| list_projects_in_dir(&dir)) {
        Ok(legacy_projects) => {
            for project in legacy_projects {
                if project_keys.insert(normalized_path_key(Path::new(&project.path))) {
                    projects.push(project);
                }
            }
        }
        Err(error) => eprintln!("Warning: could not load historical projects: {error}"),
    }
    projects.truncate(MAX_RECENT_PROJECTS);
    Ok(projects)
}

fn list_recent_summaries(recent_paths: Vec<PathBuf>) -> (Vec<ProjectSummary>, HashSet<String>) {
    let mut projects = Vec::new();
    let mut project_keys = HashSet::new();
    for path in recent_paths {
        let canonical_path = match canonical_existing_project_path(&path) {
            Ok(path) => path,
            Err(error) => {
                eprintln!(
                    "Warning: skipping unavailable recent project '{}': {error}",
                    path.display()
                );
                continue;
            }
        };
        let key = path_key(&canonical_path);
        if project_keys.contains(&key) {
            continue;
        }
        let content = match read_project_file(&canonical_path) {
            Ok(content) => content,
            Err(error) => {
                eprintln!(
                    "Warning: skipping unreadable recent project '{}': {error}",
                    canonical_path.display()
                );
                continue;
            }
        };
        let document = match decode_project_content(&content) {
            Ok(document) => document,
            Err(error) => {
                eprintln!(
                    "Warning: skipping corrupt recent project '{}': {error}",
                    canonical_path.display()
                );
                continue;
            }
        };
        project_keys.insert(key);
        projects.push(project_summary(document, &canonical_path));
        if projects.len() == MAX_RECENT_PROJECTS {
            break;
        }
    }
    (projects, project_keys)
}

fn project_summary(document: ProjectDocument, path: &Path) -> ProjectSummary {
    ProjectSummary {
        id: document.id,
        path: path.to_string_lossy().into_owned(),
        name: document.name,
        resolution: document.resolution,
        fps: document.fps,
        created_at: document.created_at,
        modified_at: document.modified_at,
        schema_version: document.schema_version,
        media_count: document.media.len(),
    }
}

fn list_projects_in_dir(dir: &Path) -> Result<Vec<ProjectSummary>, String> {
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let entries = fs::read_dir(dir).map_err(|e| format!("Could not list projects: {e}"))?;
    let mut projects = Vec::new();
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                eprintln!("Warning: could not read a project directory entry: {error}");
                continue;
            }
        };
        let path = entry.path();
        if !path
            .extension()
            .and_then(|value| value.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("amvproj"))
        {
            continue;
        }
        let source_content = match read_project_file(&path) {
            Ok(content) => content,
            Err(error) => {
                eprintln!(
                    "Warning: skipping project whose file could not be read '{}': {error}",
                    path.display()
                );
                continue;
            }
        };
        // Listing must not migrate or otherwise modify projects on disk.
        let document = match decode_project_content(&source_content) {
            Ok(document) => document,
            Err(error) => {
                eprintln!(
                    "Warning: skipping unreadable project '{}': {error}",
                    path.display()
                );
                continue;
            }
        };
        let canonical_path = fs::canonicalize(&path).unwrap_or(path);
        projects.push(project_summary(document, &canonical_path));
    }
    projects.sort_by_key(|project| std::cmp::Reverse(project.modified_at));
    projects.truncate(30);
    Ok(projects)
}

#[tauri::command]
fn open_project(app: tauri::AppHandle, id: String) -> Result<ProjectDocument, String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    let dir = projects_dir(&app)?;
    let path = project_path(&dir, &id)?;
    let source_content =
        read_project_file(&path).map_err(|e| format!("Could not read project: {e}"))?;
    let (mut document, _) = migrate_project_content_if_needed(&path, source_content)?;
    refresh_approved_media(&mut document, &path, &HashSet::new());
    Ok(document)
}

#[tauri::command]
// Retained for frontend compatibility; route to session saves once migration is complete.
fn save_project(
    app: tauri::AppHandle,
    mut document: ProjectDocument,
    sessions: State<'_, ProjectSessions>,
) -> Result<ProjectDocument, String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    document.modified_at = now_millis()?;
    for media in &mut document.media {
        media.missing = false;
    }
    let directory = projects_dir(&app)?;
    save_legacy_project(sessions.inner(), &document, &directory)?;
    for media in &mut document.media {
        media.missing = true;
    }
    Ok(document)
}

#[derive(Deserialize)]
struct MediaPathsRequest {
    paths: Vec<String>,
    #[serde(rename = "requestId")]
    request_id: Option<String>,
}

#[tauri::command]
async fn pick_session_media(
    window: tauri::WebviewWindow,
    session_id: String,
    title: String,
    filter: String,
    extensions: Vec<String>,
    multiple: bool,
) -> Result<Vec<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    tauri::async_runtime::spawn_blocking(move || {
        let app = window.app_handle();
        media_project_path(app, &session_id)?;
        let extensions: Vec<_> = extensions.iter().map(String::as_str).collect();
        let dialog = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title(title)
            .add_filter(filter, &extensions);
        let selected = if multiple {
            dialog.blocking_pick_files().unwrap_or_default()
        } else {
            dialog.blocking_pick_file().into_iter().collect()
        };
        let mut paths = Vec::new();
        for selected in selected {
            let path = selected.into_path().map_err(|e| e.to_string())?;
            if path.is_absolute() {
                add_approved_media_path(app, &session_id, &path)?;
                paths.push(path.to_string_lossy().into_owned());
            }
        }
        Ok(paths)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Deserialize)]
struct FfprobeOutput {
    #[serde(default)]
    streams: Vec<FfprobeStream>,
    format: Option<FfprobeFormat>,
}

#[derive(Deserialize)]
struct FfprobeStream {
    index: Option<u32>,
    codec_type: Option<String>,
    codec_name: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    avg_frame_rate: Option<String>,
    r_frame_rate: Option<String>,
    sample_rate: Option<String>,
    channels: Option<u32>,
    duration: Option<String>,
    #[serde(default)]
    disposition: FfprobeStreamDisposition,
}

#[derive(Deserialize, Default)]
struct FfprobeStreamDisposition {
    #[serde(default)]
    attached_pic: u8,
    #[serde(default)]
    default: u8,
}

#[derive(Deserialize)]
struct FfprobeFormat {
    format_name: Option<String>,
    duration: Option<String>,
}

#[derive(Serialize)]
struct ExactFrameRate {
    numerator: u64,
    denominator: u64,
}

#[derive(Serialize)]
struct ImportedMediaMetadata {
    #[serde(skip_serializing_if = "Option::is_none")]
    container: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    codec: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration_seconds: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    frame_rate: Option<ExactFrameRate>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sample_rate_hz: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    channels: Option<u32>,
}

fn parse_positive_integer(value: Option<&str>) -> Option<u32> {
    value?.parse::<u32>().ok().filter(|value| *value > 0)
}

fn parse_nonnegative_seconds(value: Option<&str>) -> Option<f64> {
    value?
        .parse::<f64>()
        .ok()
        .filter(|seconds| seconds.is_finite() && *seconds >= 0.0)
}

fn parse_frame_rate(value: Option<&str>) -> Option<ExactFrameRate> {
    let (numerator, denominator) = value?.split_once('/')?;
    let numerator = numerator.parse::<u64>().ok()?;
    let denominator = denominator.parse::<u64>().ok()?;
    (numerator > 0 && denominator > 0).then_some(ExactFrameRate {
        numerator,
        denominator,
    })
}

impl FfprobeOutput {
    fn uses_image_demuxer(&self) -> bool {
        self.format
            .as_ref()
            .and_then(|format| format.format_name.as_deref())
            == Some("image2")
    }

    fn video_stream(&self) -> Option<&FfprobeStream> {
        self.streams.iter().find(|stream| {
            stream.codec_type.as_deref() == Some("video") && stream.disposition.attached_pic == 0
        })
    }

    fn audio_stream(&self) -> Option<&FfprobeStream> {
        let mut streams = self
            .streams
            .iter()
            .filter(|stream| stream.codec_type.as_deref() == Some("audio"));
        let first = streams.next()?;
        if first.disposition.default != 0 {
            return Some(first);
        }
        streams
            .find(|stream| stream.disposition.default != 0)
            .or(Some(first))
    }
}

fn media_metadata(output: &FfprobeOutput) -> Result<(MediaType, Option<Value>), String> {
    let video_stream = output.video_stream();
    let audio_stream = output.audio_stream();
    let (media_type, primary_stream) = if let Some(stream) = video_stream {
        (MediaType::Video, stream)
    } else if let Some(stream) = audio_stream {
        (MediaType::Audio, stream)
    } else {
        return Err("FFprobe n'a trouvé aucun flux audio ou vidéo exploitable.".into());
    };

    let format = output.format.as_ref();
    let metadata = ImportedMediaMetadata {
        container: format.and_then(|format| format.format_name.clone()),
        codec: primary_stream.codec_name.clone(),
        duration_seconds: format
            .and_then(|format| parse_nonnegative_seconds(format.duration.as_deref()))
            .or_else(|| parse_nonnegative_seconds(primary_stream.duration.as_deref())),
        width: if media_type == MediaType::Video {
            primary_stream.width.filter(|value| *value > 0)
        } else {
            None
        },
        height: if media_type == MediaType::Video {
            primary_stream.height.filter(|value| *value > 0)
        } else {
            None
        },
        frame_rate: if media_type == MediaType::Video {
            parse_frame_rate(primary_stream.avg_frame_rate.as_deref())
                .or_else(|| parse_frame_rate(primary_stream.r_frame_rate.as_deref()))
        } else {
            None
        },
        sample_rate_hz: if media_type == MediaType::Audio {
            parse_positive_integer(primary_stream.sample_rate.as_deref())
        } else {
            None
        },
        channels: if media_type == MediaType::Audio {
            primary_stream.channels.filter(|value| *value > 0)
        } else {
            None
        },
    };
    let value = serde_json::to_value(metadata)
        .map_err(|error| format!("Impossible d'enregistrer les métadonnées média : {error}"))?;
    let value = (!value.as_object().is_some_and(serde_json::Map::is_empty)).then_some(value);
    Ok((media_type, value))
}

fn probe_av_media(path: &Path) -> Result<(MediaType, Option<Value>), String> {
    media_metadata(&probe_av_streams(path)?)
        .map_err(|error| format!("Analyse impossible pour « {} » : {error}", path.display()))
}

fn av_probe_command(path: &Path) -> Result<Command, String> {
    let mut command = media_command("ffprobe")?;
    command.args([
        "-v",
        "error",
        "-show_entries",
        "format=format_name,duration:stream=index,codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,sample_rate,channels,duration:stream_disposition=attached_pic,default",
        "-of",
        "json",
    ]);
    command.args(export_process::LOCAL_MEDIA_INPUT);
    export_process::allow_image_demuxer(&mut command);
    command.args(["-pattern_type", "none"]).arg(path);
    Ok(command)
}

fn probe_av_streams(path: &Path) -> Result<FfprobeOutput, String> {
    probe_av_streams_controlled(path, &|| Ok(()))
}

fn probe_av_streams_controlled(
    path: &Path,
    check: &impl Fn() -> Result<(), String>,
) -> Result<FfprobeOutput, String> {
    let (output, truncated) = export_process::run(
        &mut av_probe_command(path)?,
        "FFprobe",
        Some(export_process::PROBE_TIMEOUT),
        check,
        |stdout| export_process::drain_bounded(stdout, 1024 * 1024),
    )
    .map_err(|error| {
        format!(
            "FFprobe n’a pas pu lire le média « {} » : {error}",
            path.display()
        )
    })?;
    if truncated {
        return Err("Le média contient trop de métadonnées pour être analysé.".into());
    }
    serde_json::from_slice(&output)
        .map_err(|error| format!("Analyse impossible pour « {} » : {error}", path.display()))
}

/// The import smoke test decodes only the first frame. A RIFF/WAVE header can
/// prove that the tail is missing without reading the entire audio stream.
fn validate_wave_length(path: &Path) -> Result<(), String> {
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("wav"))
    {
        return Ok(());
    }
    let mut file =
        fs::File::open(path).map_err(|error| format!("Le WAV est inaccessible : {error}"))?;
    let actual = file.metadata().map_err(|error| error.to_string())?.len();
    let mut header = [0; 12];
    if actual < header.len() as u64 {
        return Ok(()); // The decoder diagnoses short or unrecognizable headers.
    }
    file.read_exact(&mut header)
        .map_err(|error| error.to_string())?;
    if &header[..4] != b"RIFF" || &header[8..] != b"WAVE" {
        return Ok(()); // RF64 and other formats are handled by FFmpeg.
    }
    let size = u32::from_le_bytes(header[4..8].try_into().unwrap());
    let declared = u64::from(size) + 8;
    if size != u32::MAX && declared > actual {
        return Err(format!(
            "Ce WAV est incomplet. Utilise une nouvelle copie provenant de la source.\nRIFF : {declared} octets annoncés, {actual} disponibles."
        ));
    }
    Ok(())
}

fn create_media_reference(path: String) -> Result<MediaReference, String> {
    create_media_reference_controlled(path, &|| Ok(()))
}

fn create_media_reference_controlled(
    path: String,
    check: &impl Fn() -> Result<(), String>,
) -> Result<MediaReference, String> {
    check()?;
    let file = canonical_local_media_path(Path::new(&path))
        .map_err(|error| format!("Le fichier média est inaccessible : {error}"))?;
    if !file.is_file() {
        return Err(format!(
            "Le fichier média est introuvable ou inaccessible : {path}"
        ));
    }
    let name = file
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| format!("Nom de fichier média invalide : {path}"))?
        .to_string();
    let extension = file
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    validate_wave_length(&file)?;
    let image = match extension.as_str() {
        "mp4" | "mkv" | "mov" | "avi" | "webm" | "m4v" | "wav" | "mp3" | "flac" | "aac" | "m4a"
        | "ogg" | "ts" | "mts" | "m2ts" | "mpg" | "mpeg" | "flv" | "wmv" | "opus" | "aiff"
        | "aif" | "wma" => false,
        "png" | "jpg" | "jpeg" | "webp" | "bmp" | "gif" | "tif" | "tiff" | "avif" => true,
        _ => {
            return Err(format!(
                "Extension de média non prise en charge : {extension}"
            ));
        }
    };
    // Derive metadata and the stream to decode from the same probe.
    let streams = probe_av_streams_controlled(&file, check)?;
    let (media_type, metadata) = if image {
        let stream = streams
            .video_stream()
            .ok_or_else(|| format!("Aucune image exploitable dans « {name} »."))?;
        if !stream.codec_name.as_deref().is_some_and(|codec| {
            matches!(
                codec,
                "png" | "mjpeg" | "webp" | "bmp" | "gif" | "tiff" | "av1"
            )
        }) || streams.audio_stream().is_some()
            || stream.width.unwrap_or(0) == 0
            || stream.height.unwrap_or(0) == 0
        {
            return Err(format!(
                "Le contenu de « {name} » n'est pas une image prise en charge."
            ));
        }
        (MediaType::Image, None)
    } else {
        media_metadata(&streams)
            .map_err(|error| format!("Analyse impossible pour « {} » : {error}", file.display()))?
    };
    let primary = if media_type == MediaType::Audio {
        streams.audio_stream()
    } else {
        streams.video_stream()
    }
    .and_then(|stream| stream.index)
    .ok_or_else(|| format!("Le flux principal de « {name} » est introuvable."))?;
    let stream = format!("0:{primary}");
    let mut command = media_command("ffmpeg")?;
    command
        .args(["-hide_banner", "-loglevel", "error", "-xerror"])
        .args(export_process::LOCAL_MEDIA_INPUT);
    if streams.uses_image_demuxer() {
        export_process::allow_image_demuxer(&mut command);
        export_process::literal_image_input(&mut command);
    }
    command.arg("-i").arg(&file).args([
        "-map",
        &stream,
        if media_type == MediaType::Audio {
            "-frames:a"
        } else {
            "-frames:v"
        },
        "1",
        "-f",
        "null",
        "-",
    ]);
    export_process::run(
        &mut command,
        "FFmpeg",
        Some(std::time::Duration::from_secs(30)),
        check,
        |stdout| export_process::drain_bounded(stdout, 4096).map(|_| ()),
    )
    .map_err(|error| format!("Le média « {name} » ne peut pas être décodé : {error}"))?;
    Ok(MediaReference {
        id: Uuid::new_v4().to_string(),
        path,
        name,
        media_type,
        metadata,
        missing: false,
    })
}

fn create_media_references_from_paths(
    paths: Vec<String>,
    progress: impl Fn(usize),
    check: &(impl Fn() -> Result<(), String> + Sync),
) -> Result<Vec<MediaReference>, String> {
    // Each probe starts external decoders. Bound concurrency and preserve
    // request order, including which error is reported to the editor.
    let mut refs = Vec::with_capacity(paths.len());
    let workers = std::thread::available_parallelism().map_or(1, |n| n.get().min(3));
    for batch in paths.chunks(workers) {
        check()?;
        std::thread::scope(|scope| -> Result<(), String> {
            let jobs = batch
                .iter()
                .skip(1)
                .map(|path| {
                    std::thread::Builder::new().spawn_scoped(scope, || {
                        create_media_reference_controlled(path.clone(), check)
                    })
                })
                .collect::<Vec<_>>();
            refs.push(create_media_reference_controlled(batch[0].clone(), check)?);
            for (path, job) in batch.iter().skip(1).zip(jobs) {
                refs.push(match job {
                    Ok(handle) => handle.join().map_err(|_| "mediaImportFailed")??,
                    Err(_) => create_media_reference_controlled(path.clone(), check)?,
                });
            }
            Ok(())
        })?;
        check()?;
        progress(refs.len());
    }
    check()?;
    Ok(refs)
}

#[tauri::command]
fn cancel_media_import(
    window: tauri::WebviewWindow,
    jobs: State<'_, MediaReadJobs>,
    request_id: String,
) {
    jobs.imports.cancel(window.label(), &request_id);
}

#[tauri::command]
async fn create_media_references(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    on_progress: tauri::ipc::Channel<usize>,
    req: MediaPathsRequest,
    session_id: String,
    locale: Option<String>,
) -> Result<Vec<MediaReference>, String> {
    let jobs = app.state::<MediaReadJobs>();
    let cancelled = Arc::new(AtomicBool::new(false));
    let job = jobs.imports.start(
        req.request_id,
        window.label(),
        &cancelled,
        "mediaImportFailed",
    )?;
    tauri::async_runtime::spawn_blocking(move || {
        let check = || check_media_read(&cancelled);
        if job.is_some() {
            on_progress.send(0).map_err(|error| error.to_string())?;
        }
        let _job = job;
        check()?;
        let project_path = media_project_path(&app, &session_id)?;
        let base = Path::new(project_path.as_deref().unwrap_or_default());
        let paths: Vec<_> = req
            .paths
            .iter()
            .map(|path| resolve_media_path(path, base))
            .collect();
        if paths.iter().any(|path| !path.is_absolute()) {
            return Err("mediaPreviewDenied".into());
        }
        let pending = {
            let sessions = app.state::<ProjectSessions>();
            let sessions = sessions.sessions.lock().map_err(|e| e.to_string())?;
            let session = sessions.get(&session_id).ok_or("mediaPreviewDenied")?;
            paths
                .iter()
                .filter(|path| !session.media_paths.contains(*path))
                .cloned()
                .collect::<std::collections::BTreeSet<_>>()
        };
        check()?;
        if !pending.is_empty()
            && !derush_consent::confirm_import(
                &window,
                locale.as_deref() == Some("fr"),
                &pending.into_iter().collect::<Vec<_>>(),
                &cancelled,
            )?
        {
            return Ok(Vec::new());
        }
        let references = create_media_references_from_paths(
            paths
                .iter()
                .map(|path| path.to_string_lossy().into_owned())
                .collect(),
            |completed| {
                let _ = on_progress.send(completed);
            },
            &check,
        )?;
        let state = app.state::<ProjectSessions>();
        let mut sessions = state.sessions.lock().map_err(|e| e.to_string())?;
        check()?;
        sessions
            .get_mut(&session_id)
            .ok_or("mediaPreviewDenied")?
            .media_paths
            .extend(
                paths
                    .into_iter()
                    .chain(references.iter().map(|media| PathBuf::from(&media.path))),
            );
        Ok(references)
    })
    .await
    .map_err(|error| format!("L'analyse des médias a échoué : {error}"))?
}

fn canonical_video_preview_path(path: &Path) -> Result<PathBuf, String> {
    let is_supported_video = path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            matches!(
                extension.to_ascii_lowercase().as_str(),
                "mp4" | "mkv" | "mov" | "avi" | "webm" | "m4v"
            )
        });
    if !is_supported_video {
        return Err("Le média sélectionné n'est pas une vidéo prise en charge.".into());
    }
    if !path.is_absolute() {
        return Err("Le chemin de la vidéo doit être absolu.".into());
    }
    let canonical = canonical_local_media_path(path)
        .map_err(|error| format!("La vidéo est introuvable ou inaccessible : {error}"))?;
    if !canonical.is_file() {
        return Err("Le chemin sélectionné ne désigne pas un fichier vidéo.".into());
    }
    OpenOptions::new()
        .read(true)
        .open(&canonical)
        .map_err(|error| format!("La vidéo ne peut pas être lue : {error}"))?;
    Ok(canonical)
}

fn canonical_audio_preview_path(
    path: &Path,
    project_path: Option<&Path>,
) -> Result<PathBuf, String> {
    let candidate = if path.is_absolute() {
        path.to_path_buf()
    } else {
        let project_path = project_path.ok_or_else(|| {
            "Le chemin relatif de l'audio nécessite le chemin de son projet.".to_string()
        })?;
        if !project_path
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("amvproj"))
        {
            return Err("Le chemin du projet est invalide pour résoudre cet audio.".into());
        }
        let project_path = canonical_local_media_path(project_path)
            .map_err(|error| format!("Le projet est introuvable ou inaccessible : {error}"))?;
        if !project_path.is_file() {
            return Err("Le chemin du projet ne désigne pas un fichier.".into());
        }
        project_path
            .parent()
            .unwrap_or_else(|| Path::new(""))
            .join(path)
    };
    let is_supported_audio = candidate
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            matches!(
                extension.to_ascii_lowercase().as_str(),
                "wav" | "mp3" | "flac" | "aac" | "m4a" | "ogg"
            )
        });
    if !is_supported_audio {
        return Err("Le média sélectionné n'est pas un audio pris en charge.".into());
    }
    let canonical = canonical_local_media_path(&candidate)
        .map_err(|error| format!("L'audio est introuvable ou inaccessible : {error}"))?;
    if !canonical.is_file() {
        return Err("Le chemin sélectionné ne désigne pas un fichier audio.".into());
    }
    OpenOptions::new()
        .read(true)
        .open(&canonical)
        .map_err(|error| format!("L'audio ne peut pas être lu : {error}"))?;
    Ok(canonical)
}

#[tauri::command]
async fn allow_video_preview(
    app: tauri::AppHandle,
    path: String,
    session_id: String,
) -> Result<String, String> {
    authorize_media_preview(app, MediaType::Video, path, session_id).await
}

#[tauri::command]
async fn allow_audio_preview(
    app: tauri::AppHandle,
    path: String,
    session_id: String,
) -> Result<String, String> {
    authorize_media_preview(app, MediaType::Audio, path, session_id).await
}

#[tauri::command]
fn playable_media_url(
    app: tauri::AppHandle,
    path: String,
    session_id: String,
) -> Result<String, String> {
    media_server(&app)?
        .authorized_url(Path::new(&path), &session_id)
        .ok_or_else(|| "mediaPreviewDenied".into())
}

fn media_server(
    app: &tauri::AppHandle,
) -> Result<State<'_, Arc<media_server::MediaServer>>, String> {
    app.try_state()
        .ok_or_else(|| "mediaStreamUnavailable".into())
}

fn media_is_authorized(app: &tauri::AppHandle, path: &Path, session: &str) -> bool {
    media_server(app).is_ok_and(|server| server.is_currently_authorized(path, session))
}

fn media_project_path(app: &tauri::AppHandle, session: &str) -> Result<Option<String>, String> {
    let sessions = app.state::<ProjectSessions>();
    let active = sessions
        .sessions
        .lock()
        .map_err(|error| error.to_string())?;
    let path = &active.get(session).ok_or("mediaPreviewDenied")?.path;
    Ok((!path.as_os_str().is_empty()).then(|| path.to_string_lossy().into_owned()))
}

fn add_approved_media_path(
    app: &tauri::AppHandle,
    session: &str,
    path: &Path,
) -> Result<(), String> {
    let sessions = app.state::<ProjectSessions>();
    let mut active = sessions.sessions.lock().map_err(|e| e.to_string())?;
    active
        .get_mut(session)
        .ok_or("mediaPreviewDenied")?
        .media_paths
        .insert(path.into());
    Ok(())
}

fn require_media_reference(
    app: &tauri::AppHandle,
    session: &str,
    path: &str,
) -> Result<Option<String>, String> {
    let sessions = app.state::<ProjectSessions>();
    let active = sessions.sessions.lock().map_err(|e| e.to_string())?;
    let session = active.get(session).ok_or("mediaPreviewDenied")?;
    if !session
        .media_paths
        .contains(&resolve_media_path(path, &session.path))
    {
        return Err("mediaPreviewDenied".into());
    }
    Ok((!session.path.as_os_str().is_empty()).then(|| session.path.to_string_lossy().into_owned()))
}

fn grant_media(app: &tauri::AppHandle, path: &Path, session: &str) -> Result<String, String> {
    let sessions = app.state::<ProjectSessions>();
    let active = sessions
        .sessions
        .lock()
        .map_err(|error| error.to_string())?;
    if !active.contains_key(session) {
        return Err("mediaPreviewDenied".into());
    }
    // Hold the session lock until registration, in the same order as close.
    media_server(app)?.register(path, Some(session))
}

fn generated_media_path(path: &Path) -> Result<PathBuf, String> {
    let parent = path.parent().ok_or("mediaPreviewDenied")?;
    let name = path.file_name().ok_or("mediaPreviewDenied")?;
    Ok(parent
        .canonicalize()
        .map_err(|error| error.to_string())?
        .join(name))
}

fn generated_media_url(
    app: &tauri::AppHandle,
    path: &Path,
    session: &str,
) -> Result<String, String> {
    grant_media(app, &generated_media_path(path)?, session)
}

fn check_original_media_path(app: &tauri::AppHandle, path: &Path) -> Result<(), String> {
    let proxy_cache = store_path::dir(app, "cache")?.join("validated-video-proxies");
    // Proxy aliases and cache files may only be granted by proxy generation.
    if proxy_cache
        .canonicalize()
        .is_ok_and(|root| path.starts_with(root))
    {
        return Err("mediaPreviewDenied".into());
    }
    Ok(())
}

async fn authorize_media_preview(
    app: tauri::AppHandle,
    media_type: MediaType,
    path: String,
    session: String,
) -> Result<String, String> {
    // Path resolution and opening the file can stall on a sleeping drive.
    // Keep the entire check off the window thread, including queued requests.
    tauri::async_runtime::spawn_blocking(move || {
        let project_path = require_media_reference(&app, &session, &path)?;
        resolve_media_preview(media_type, &path, project_path.as_deref(), |canonical| {
            check_original_media_path(&app, canonical)?;
            // A switch or a close may have happened during disk access.
            if require_media_reference(&app, &session, &path)? != project_path {
                return Err("mediaPreviewDenied".into());
            }
            add_approved_media_path(&app, &session, canonical)?;
            grant_media(&app, canonical, &session).map(|_| ())
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

fn resolve_media_preview(
    media_type: MediaType,
    path: &str,
    project_path: Option<&str>,
    allow: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<String, String> {
    let path = Path::new(path);
    let project_path = project_path.map(Path::new);
    let canonical = match media_type {
        MediaType::Video if path.is_absolute() || project_path.is_none() => {
            canonical_video_preview_path(path)?
        }
        MediaType::Video => canonical_video_thumbnail_source(path, project_path)?,
        MediaType::Audio => canonical_audio_preview_path(path, project_path)?,
        MediaType::Image => canonical_image_thumbnail_source(path, project_path)?,
    };
    allow(&canonical)?;
    Ok(canonical.to_string_lossy().into_owned())
}

const IMAGE_THUMBNAIL_MAX_SIZE: i32 = 128;
const IMAGE_THUMBNAIL_CACHE_VERSION: &str = "image-thumbnail-v1";
const VIDEO_THUMBNAIL_CACHE_VERSION: &str = "video-thumbnail-v2";
const VIDEO_THUMBNAIL_CACHE_LIMIT_BYTES: u64 = 128 * 1024 * 1024;
const VIDEO_THUMBNAIL_BATCH_LIMIT: usize = 8;
const VIDEO_THUMBNAIL_GROUP_LIMIT: usize = 4;
const VIDEO_THUMBNAIL_TRIM_INTERVAL: usize = 64;

static VIDEO_THUMBNAIL_WRITES: AtomicUsize = AtomicUsize::new(0);
static VIDEO_THUMBNAIL_TRIM: Mutex<()> = Mutex::new(());
struct VideoThumbnailPool {
    active: Mutex<Vec<Vec<PathBuf>>>,
    changed: Condvar,
    process_limit: usize,
    can_group: bool,
}

static VIDEO_THUMBNAIL_WORK: LazyLock<VideoThumbnailPool> = LazyLock::new(|| {
    let cpus = std::thread::available_parallelism().map_or(1, usize::from);
    VideoThumbnailPool {
        active: Mutex::default(),
        changed: Condvar::new(),
        process_limit: if cpus <= 4 { 1 } else { 2 },
        can_group: cpus >= 8,
    }
});
type MediaVersion = (u64, u128);
#[derive(Clone, Copy)]
struct VideoThumbnailSource {
    version: MediaVersion,
    cover_seek: f64,
    can_group: bool,
}

static VIDEO_THUMBNAIL_SOURCES: LazyLock<Mutex<HashMap<PathBuf, VideoThumbnailSource>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

struct VideoThumbnailSlot<'a>(&'a [PathBuf]);

impl<'a> VideoThumbnailSlot<'a> {
    fn acquire(
        paths: &'a [PathBuf],
        check: &impl Fn() -> Result<(), String>,
    ) -> Result<Self, String> {
        let pool = &*VIDEO_THUMBNAIL_WORK;
        let mut active = pool.active.lock().map_err(|error| error.to_string())?;
        while active.len() >= pool.process_limit
            || active.iter().flatten().any(|path| paths.contains(path))
        {
            check()?;
            (active, _) = pool
                .changed
                .wait_timeout(active, Duration::from_millis(25))
                .map_err(|error| error.to_string())?;
        }
        check()?;
        active.push(paths.to_vec());
        Ok(Self(paths))
    }
}

impl Drop for VideoThumbnailSlot<'_> {
    fn drop(&mut self) {
        let pool = &*VIDEO_THUMBNAIL_WORK;
        if let Ok(mut active) = pool.active.lock() {
            active.retain(|paths| paths != self.0);
            pool.changed.notify_all();
        }
    }
}

#[derive(Default)]
struct MediaReadJobs {
    thumbnails: Arc<MediaReadQueue>,
    imports: Arc<MediaReadQueue>,
}

impl MediaReadJobs {
    fn cancel_owner(&self, owner: &str) {
        self.thumbnails.cancel_owner(owner);
        self.imports.cancel_owner(owner);
    }
}

#[derive(Default)]
struct MediaReadQueue(Mutex<HashMap<String, (String, Arc<AtomicBool>)>>);

impl MediaReadQueue {
    fn start(
        self: &Arc<Self>,
        id: Option<String>,
        owner: &str,
        flag: &Arc<AtomicBool>,
        busy: &str,
    ) -> Result<Option<MediaReadJob>, String> {
        let Some(id) = id else { return Ok(None) };
        Uuid::parse_str(&id).map_err(|error| error.to_string())?;
        let mut jobs = self.0.lock().map_err(|error| error.to_string())?;
        if jobs.contains_key(&id) || jobs.len() >= 16 {
            return Err(busy.into());
        }
        jobs.insert(id.clone(), (owner.to_owned(), flag.clone()));
        Ok(Some(MediaReadJob {
            queue: self.clone(),
            id,
        }))
    }

    fn cancel(&self, owner: &str, id: &str) {
        if let Ok(jobs) = self.0.lock()
            && let Some((_, flag)) = jobs.get(id).filter(|(label, _)| label == owner)
        {
            flag.store(true, Ordering::Relaxed);
        }
    }

    fn cancel_owner(&self, owner: &str) {
        if let Ok(jobs) = self.0.lock() {
            for (_, flag) in jobs.values().filter(|(label, _)| label == owner) {
                flag.store(true, Ordering::Relaxed);
            }
        }
    }
}

fn check_media_read(flag: &AtomicBool) -> Result<(), String> {
    if flag.load(Ordering::Relaxed) {
        Err("cancelled".into())
    } else {
        Ok(())
    }
}

struct MediaReadJob {
    queue: Arc<MediaReadQueue>,
    id: String,
}

impl Drop for MediaReadJob {
    fn drop(&mut self) {
        if let Ok(mut jobs) = self.queue.0.lock() {
            jobs.remove(&self.id);
        }
    }
}
const AUDIO_WAVEFORM_CACHE_VERSION: &str = "audio-waveform-v1";
const AUDIO_WAVEFORM_HEIGHT: u32 = 96;
const AUDIO_WAVEFORM_PIXELS_PER_SECOND: f64 = 160.0;
const AUDIO_WAVEFORM_MIN_WIDTH: u32 = 1024;
const AUDIO_WAVEFORM_MAX_WIDTH: u32 = 32768;
const AUDIO_WAVEFORM_CACHE_LIMIT_BYTES: u64 = 128 * 1024 * 1024;

fn is_supported_image_path(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            matches!(
                extension.to_ascii_lowercase().as_str(),
                "png" | "jpg" | "jpeg" | "webp" | "bmp" | "gif"
            )
        })
}

fn is_supported_video_path(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            matches!(
                extension.to_ascii_lowercase().as_str(),
                "mp4" | "mkv" | "mov" | "avi" | "webm" | "m4v"
            )
        })
}

fn canonical_image_thumbnail_source(
    path: &Path,
    project_path: Option<&Path>,
) -> Result<PathBuf, String> {
    let candidate = if path.is_absolute() {
        path.to_path_buf()
    } else {
        let project_path = project_path.ok_or_else(|| {
            "Le chemin relatif de l’image nécessite le chemin de son projet.".to_string()
        })?;
        if !project_path
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("amvproj"))
        {
            return Err("Le chemin du projet est invalide pour résoudre cette image.".into());
        }
        let project_path = canonical_local_media_path(project_path)
            .map_err(|error| format!("Le projet est introuvable ou inaccessible : {error}"))?;
        if !project_path.is_file() {
            return Err("Le chemin du projet ne désigne pas un fichier.".into());
        }
        project_path
            .parent()
            .unwrap_or_else(|| Path::new(""))
            .join(path)
    };

    if !is_supported_image_path(&candidate) {
        return Err(
            "Le format de cette image n’est pas pris en charge pour les miniatures.".into(),
        );
    }
    let canonical = canonical_local_media_path(&candidate)
        .map_err(|error| format!("L’image est introuvable ou inaccessible : {error}"))?;
    if !canonical.is_file() {
        return Err("Le chemin de l’image ne désigne pas un fichier.".into());
    }
    OpenOptions::new()
        .read(true)
        .open(&canonical)
        .map_err(|error| format!("L’image ne peut pas être lue : {error}"))?;
    Ok(canonical)
}

fn canonical_video_thumbnail_source(
    path: &Path,
    project_path: Option<&Path>,
) -> Result<PathBuf, String> {
    let candidate = if path.is_absolute() {
        path.to_path_buf()
    } else {
        let project_path = project_path.ok_or_else(|| {
            "Le chemin relatif de la vidéo nécessite le chemin de son projet.".to_string()
        })?;
        if !project_path
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("amvproj"))
        {
            return Err("Le chemin du projet est invalide pour résoudre cette vidéo.".into());
        }
        let project_path = canonical_local_media_path(project_path)
            .map_err(|error| format!("Le projet est introuvable ou inaccessible : {error}"))?;
        if !project_path.is_file() {
            return Err("Le chemin du projet ne désigne pas un fichier.".into());
        }
        project_path
            .parent()
            .unwrap_or_else(|| Path::new(""))
            .join(path)
    };

    if !is_supported_video_path(&candidate) {
        return Err(
            "Le format de cette vidéo n’est pas pris en charge pour les miniatures.".into(),
        );
    }
    let canonical = canonical_local_media_path(&candidate)
        .map_err(|error| format!("La vidéo est introuvable ou inaccessible : {error}"))?;
    if !canonical.is_file() {
        return Err("Le chemin de la vidéo ne désigne pas un fichier.".into());
    }
    OpenOptions::new()
        .read(true)
        .open(&canonical)
        .map_err(|error| format!("La vidéo ne peut pas être lue : {error}"))?;
    Ok(canonical)
}

fn image_thumbnail_cache_key(path: &Path, size: u64, modified_nanos: u128) -> String {
    let mut identity = path.to_string_lossy().as_bytes().to_vec();
    identity.extend_from_slice(&size.to_le_bytes());
    identity.extend_from_slice(&modified_nanos.to_le_bytes());
    let mut hash = 0xcbf29ce484222325_u64;
    for byte in identity {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{IMAGE_THUMBNAIL_CACHE_VERSION}-{hash:016x}.bmp")
}

fn video_thumbnail_cache_key_at(
    path: &Path,
    size: u64,
    modified_nanos: u128,
    seek_seconds: f64,
) -> String {
    let key = image_thumbnail_cache_key(path, size, modified_nanos);
    let timestamp_millis = (seek_seconds * 1000.0).min(u64::MAX as f64).round() as u64;
    key.replace(IMAGE_THUMBNAIL_CACHE_VERSION, VIDEO_THUMBNAIL_CACHE_VERSION)
        .replace(".bmp", &format!("-{timestamp_millis}.bmp"))
}

fn audio_waveform_cache_key(path: &Path, size: u64, modified_nanos: u128) -> String {
    let mut identity = path.to_string_lossy().as_bytes().to_vec();
    identity.extend_from_slice(&size.to_le_bytes());
    identity.extend_from_slice(&modified_nanos.to_le_bytes());
    let mut hash = 0xcbf29ce484222325_u64;
    for byte in identity {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{AUDIO_WAVEFORM_CACHE_VERSION}-{hash:016x}.png")
}

fn is_valid_cached_waveform(path: &Path) -> bool {
    let Ok(metadata) = fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() || metadata.len() <= 24 {
        return false;
    }
    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    let mut header = [0_u8; 24];
    if file.read_exact(&mut header).is_err()
        || &header[..8] != b"\x89PNG\r\n\x1a\n"
        || &header[12..16] != b"IHDR"
    {
        return false;
    }
    let width = u32::from_be_bytes(header[16..20].try_into().unwrap_or_default());
    let height = u32::from_be_bytes(header[20..24].try_into().unwrap_or_default());
    (AUDIO_WAVEFORM_MIN_WIDTH..=AUDIO_WAVEFORM_MAX_WIDTH).contains(&width)
        && height == AUDIO_WAVEFORM_HEIGHT
}

fn prune_audio_waveform_cache(cache_dir: &Path, keep_path: &Path) {
    let Ok(entries) = fs::read_dir(cache_dir) else {
        return;
    };
    let mut files = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let path = entry.path();
            let name = path.file_name()?.to_str()?;
            if !name.starts_with(AUDIO_WAVEFORM_CACHE_VERSION) || path == keep_path {
                return None;
            }
            let metadata = entry.metadata().ok()?;
            metadata.is_file().then(|| {
                (
                    path,
                    metadata.len(),
                    metadata.modified().unwrap_or(UNIX_EPOCH),
                )
            })
        })
        .collect::<Vec<_>>();
    let keep_size = fs::metadata(keep_path).map_or(0, |metadata| metadata.len());
    let mut total = keep_size.saturating_add(files.iter().map(|(_, size, _)| *size).sum::<u64>());
    if total <= AUDIO_WAVEFORM_CACHE_LIMIT_BYTES {
        return;
    }
    files.sort_by_key(|(_, _, modified)| *modified);
    for (path, size, _) in files {
        if total <= AUDIO_WAVEFORM_CACHE_LIMIT_BYTES {
            break;
        }
        if fs::remove_file(path).is_ok() {
            total = total.saturating_sub(size);
        }
    }
}

fn create_audio_waveform_cache(path: &Path, cache_dir: &Path) -> Result<PathBuf, String> {
    let metadata = fs::metadata(path)
        .map_err(|error| format!("Impossible de lire les informations de l’audio : {error}"))?;
    let modified_nanos = metadata
        .modified()
        .ok()
        .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |duration| duration.as_nanos());
    let cache_path = cache_dir.join(audio_waveform_cache_key(
        path,
        metadata.len(),
        modified_nanos,
    ));
    if is_valid_cached_waveform(&cache_path) {
        prune_audio_waveform_cache(cache_dir, &cache_path);
        return Ok(cache_path);
    }

    fs::create_dir_all(cache_dir)
        .map_err(|error| format!("Impossible de créer le cache des formes d’onde : {error}"))?;
    let (media_type, probed_metadata) = probe_av_media(path)?;
    if media_type != MediaType::Audio {
        return Err(
            "Le fichier sélectionné ne contient pas de piste audio prise en charge.".into(),
        );
    }
    let duration = probed_metadata
        .as_ref()
        .and_then(|metadata| metadata.get("duration_seconds"))
        .and_then(Value::as_f64)
        .filter(|duration| duration.is_finite() && *duration > 0.0)
        .ok_or_else(|| {
            "La durée de cet audio est indisponible : sa forme d’onde ne peut pas être calculée."
                .to_string()
        })?;
    let width = (duration * AUDIO_WAVEFORM_PIXELS_PER_SECOND).ceil().clamp(
        AUDIO_WAVEFORM_MIN_WIDTH as f64,
        AUDIO_WAVEFORM_MAX_WIDTH as f64,
    ) as u32;
    let temp_path = cache_dir.join(format!(
        ".{}.{}.tmp.png",
        cache_path
            .file_stem()
            .and_then(|name| name.to_str())
            .unwrap_or("audio-waveform"),
        Uuid::new_v4()
    ));
    let mut command = media_command("ffmpeg")?;
    command
        .args(["-hide_banner", "-loglevel", "error", "-y"])
        .args(export_process::LOCAL_MEDIA_INPUT);
    command.arg("-i").arg(path).args([
        "-filter_complex",
        &format!("aformat=channel_layouts=mono,showwavespic=s={width}x{AUDIO_WAVEFORM_HEIGHT}:colors=0xC47AFF:scale=sqrt[wave]"),
        "-map",
        "[wave]",
        "-frames:v",
        "1",
        "-an",
        "-sn",
        "-dn",
        "-c:v",
        "png",
        "-f",
        "image2",
    ]);
    let result = export_process::run(
        command.arg(&temp_path),
        "FFmpeg",
        Some(export_process::PROBE_TIMEOUT),
        || Ok(()),
        |stdout| export_process::drain_bounded(stdout, 0).map(|_| ()),
    );
    if result.is_err() || !is_valid_cached_waveform(&temp_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(result.err().unwrap_or_else(|| {
            format!("FFmpeg n’a pas pu analyser l’audio « {} ».", path.display())
        }));
    }
    if let Err(error) = publish_thumbnail_temp_file(&temp_path, &cache_path) {
        if is_valid_cached_waveform(&cache_path) {
            let _ = fs::remove_file(&temp_path);
            return Ok(cache_path);
        }
        let _ = fs::remove_file(&temp_path);
        return Err(format!(
            "Impossible d’enregistrer la forme d’onde : {error}"
        ));
    }
    prune_audio_waveform_cache(cache_dir, &cache_path);
    Ok(cache_path)
}

#[tauri::command]
async fn get_audio_waveform(
    app: tauri::AppHandle,
    path: String,
    session_id: String,
) -> Result<String, String> {
    let project_path = require_media_reference(&app, &session_id, &path)?;
    let cache_dir = store_path::dir(&app, "cache")?.join("audio-waveforms");
    let owner = app.clone();
    let waveform_path = tauri::async_runtime::spawn_blocking(move || {
        let source =
            canonical_audio_preview_path(Path::new(&path), project_path.as_deref().map(Path::new))?;
        check_original_media_path(&owner, &source)?;
        create_audio_waveform_cache(&source, &cache_dir)
    })
    .await
    .map_err(|error| format!("L’analyse de la forme d’onde a échoué : {error}"))??;
    generated_media_url(&app, &waveform_path, &session_id)
}

fn is_valid_cached_thumbnail(path: &Path) -> bool {
    let Ok(metadata) = fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() || metadata.len() <= 54 {
        return false;
    }
    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    let mut header = [0_u8; 26];
    if file.read_exact(&mut header).is_err()
        || &header[..2] != b"BM"
        || u64::from(u32::from_le_bytes(
            header[2..6].try_into().unwrap_or_default(),
        )) != metadata.len()
    {
        return false;
    }
    let width = i32::from_le_bytes(header[18..22].try_into().unwrap_or_default()).unsigned_abs();
    let height = i32::from_le_bytes(header[22..26].try_into().unwrap_or_default()).unsigned_abs();
    width > 0
        && height > 0
        && width <= IMAGE_THUMBNAIL_MAX_SIZE as u32
        && height <= IMAGE_THUMBNAIL_MAX_SIZE as u32
}

fn write_thumbnail_bmp(path: &Path, width: u32, height: u32, pixels: &[u8]) -> io::Result<()> {
    let image_size = u32::try_from(pixels.len())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "Thumbnail is too large"))?;
    let file_size = 14_u32
        .checked_add(40)
        .and_then(|header_size| header_size.checked_add(image_size))
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "Thumbnail is too large"))?;
    let width = i32::try_from(width)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "Thumbnail width is invalid"))?;
    let height = i32::try_from(height)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "Thumbnail height is invalid"))?;

    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    file.write_all(b"BM")?;
    file.write_all(&file_size.to_le_bytes())?;
    file.write_all(&[0; 4])?;
    file.write_all(&54_u32.to_le_bytes())?;
    file.write_all(&40_u32.to_le_bytes())?;
    file.write_all(&width.to_le_bytes())?;
    file.write_all(&(-height).to_le_bytes())?;
    file.write_all(&1_u16.to_le_bytes())?;
    file.write_all(&32_u16.to_le_bytes())?;
    file.write_all(&0_u32.to_le_bytes())?;
    file.write_all(&image_size.to_le_bytes())?;
    file.write_all(&[0; 16])?;
    file.write_all(pixels)?;
    file.sync_all()
}

#[cfg(windows)]
fn extract_shell_thumbnail(path: &Path) -> Result<(u32, u32, Vec<u8>), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::Foundation::SIZE;
    use windows::Win32::Graphics::Gdi::{
        BI_RGB, BITMAP, BITMAPINFO, BITMAPINFOHEADER, DIB_RGB_COLORS, DeleteObject, GetDC,
        GetDIBits, GetObjectW, ReleaseDC,
    };
    use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx, CoUninitialize};
    use windows::Win32::UI::Shell::{
        IShellItemImageFactory, SHCreateItemFromParsingName, SIIGBF_RESIZETOFIT,
        SIIGBF_THUMBNAILONLY,
    };
    use windows::core::PCWSTR;

    struct ComApartment;
    impl Drop for ComApartment {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }

    let initialized = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    initialized
        .ok()
        .map_err(|error| format!("Impossible d’initialiser Windows Imaging : {error}"))?;
    let _apartment = ComApartment;

    // Shell parsing APIs do not consistently accept Win32 extended-length paths
    // (`\\?\\...`), even though Rust's filesystem APIs do. Canonicalize the
    // spelling for Shell while retaining the canonical path for validation/cache.
    let shell_path = path.to_string_lossy();
    let shell_path = if let Some(unc_path) = shell_path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc_path}")
    } else if let Some(local_path) = shell_path.strip_prefix(r"\\?\") {
        local_path.to_owned()
    } else {
        shell_path.into_owned()
    };
    let wide_path = std::ffi::OsStr::new(&shell_path)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let shell_item: IShellItemImageFactory =
        unsafe { SHCreateItemFromParsingName(PCWSTR(wide_path.as_ptr()), None) }
            .map_err(|error| format!("Windows ne peut pas lire cette image : {error}"))?;
    let bitmap = unsafe {
        shell_item.GetImage(
            SIZE {
                cx: IMAGE_THUMBNAIL_MAX_SIZE,
                cy: IMAGE_THUMBNAIL_MAX_SIZE,
            },
            SIIGBF_RESIZETOFIT | SIIGBF_THUMBNAILONLY,
        )
    }
    .map_err(|error| format!("Windows n’a pas pu créer la miniature : {error}"))?;

    let mut bitmap_details = BITMAP::default();
    let object_size = unsafe {
        GetObjectW(
            bitmap.into(),
            std::mem::size_of::<BITMAP>() as i32,
            Some(&mut bitmap_details as *mut BITMAP as *mut std::ffi::c_void),
        )
    };
    if object_size != std::mem::size_of::<BITMAP>() as i32
        || bitmap_details.bmWidth <= 0
        || bitmap_details.bmHeight <= 0
        || bitmap_details.bmWidth > IMAGE_THUMBNAIL_MAX_SIZE
        || bitmap_details.bmHeight > IMAGE_THUMBNAIL_MAX_SIZE
    {
        let _ = unsafe { DeleteObject(bitmap.into()) };
        return Err("Windows a renvoyé une miniature de dimensions invalides.".into());
    }

    let width = bitmap_details.bmWidth as u32;
    let height = bitmap_details.bmHeight as u32;
    let byte_count = width
        .checked_mul(height)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or_else(|| "La taille de la miniature est invalide.".to_string())?
        as usize;
    let mut pixels = vec![0_u8; byte_count];
    let mut info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: bitmap_details.bmWidth,
            biHeight: -bitmap_details.bmHeight,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            biSizeImage: byte_count as u32,
            ..BITMAPINFOHEADER::default()
        },
        ..BITMAPINFO::default()
    };
    let device_context = unsafe { GetDC(None) };
    if device_context.0.is_null() {
        let _ = unsafe { DeleteObject(bitmap.into()) };
        return Err("Impossible de créer le contexte graphique de la miniature.".into());
    }
    let copied_lines = unsafe {
        GetDIBits(
            device_context,
            bitmap,
            0,
            height,
            Some(pixels.as_mut_ptr() as *mut std::ffi::c_void),
            &mut info,
            DIB_RGB_COLORS,
        )
    };
    unsafe {
        ReleaseDC(None, device_context);
        let _ = DeleteObject(bitmap.into());
    }
    if copied_lines != height as i32 {
        return Err("Impossible de convertir la miniature Windows.".into());
    }
    Ok((width, height, pixels))
}

#[cfg(not(windows))]
fn extract_shell_thumbnail(_path: &Path) -> Result<(u32, u32, Vec<u8>), String> {
    Err("La génération de miniatures est uniquement disponible sous Windows.".into())
}

fn create_image_thumbnail_cache(path: &Path, cache_dir: &Path) -> Result<PathBuf, String> {
    let metadata = fs::metadata(path)
        .map_err(|error| format!("Impossible de lire les informations de l’image : {error}"))?;
    let modified_nanos = metadata
        .modified()
        .ok()
        .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |duration| duration.as_nanos());
    let cache_path = cache_dir.join(image_thumbnail_cache_key(
        path,
        metadata.len(),
        modified_nanos,
    ));
    if is_valid_cached_thumbnail(&cache_path) {
        return Ok(cache_path);
    }

    fs::create_dir_all(cache_dir)
        .map_err(|error| format!("Impossible de créer le cache des miniatures : {error}"))?;
    let (width, height, pixels) = extract_shell_thumbnail(path)?;
    let temp_path = cache_dir.join(format!(
        ".{}.{}.tmp.bmp",
        cache_path
            .file_stem()
            .and_then(|name| name.to_str())
            .unwrap_or("thumbnail"),
        Uuid::new_v4()
    ));

    let write_result = write_thumbnail_bmp(&temp_path, width, height, &pixels);
    if let Err(error) = write_result {
        let _ = fs::remove_file(&temp_path);
        return Err(format!("Impossible d’enregistrer la miniature : {error}"));
    }
    if let Err(error) = publish_thumbnail_temp_file(&temp_path, &cache_path) {
        if is_valid_cached_thumbnail(&cache_path) {
            let _ = fs::remove_file(&temp_path);
            return Ok(cache_path);
        }
        let _ = fs::remove_file(&temp_path);
        return Err(format!("Impossible de publier la miniature : {error}"));
    }
    Ok(cache_path)
}

fn extract_video_frames_to_bmp(
    path: &Path,
    frames: &[(f64, PathBuf)],
    check: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    let mut command = media_command("ffmpeg")?;
    command.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-filter_threads",
        "1",
    ]);
    for (time, _) in frames {
        command
            .args(["-threads", "2", "-ss", &format!("{time:.3}")])
            .args(export_process::LOCAL_MEDIA_INPUT)
            .arg("-i")
            .arg(path);
    }
    for (index, (_, output)) in frames.iter().enumerate() {
        if frames.len() > 1 {
            command.args(["-map", &format!("{index}:v:0")]);
        }
        command
            .args([
                "-frames:v",
                "1",
                "-vf",
                "scale=128:128:force_original_aspect_ratio=decrease",
                "-an",
                "-sn",
                "-dn",
                "-f",
                "image2",
                "-threads",
                "1",
                "-vcodec",
                "bmp",
            ])
            .arg(output);
    }

    export_process::run(
        &mut command,
        "FFmpeg",
        Some(export_process::PROBE_TIMEOUT),
        check,
        |stdout| export_process::drain_bounded(stdout, 0).map(|_| ()),
    )
}

fn video_thumbnail_source_version(path: &Path) -> Result<MediaVersion, String> {
    let metadata = fs::metadata(path)
        .map_err(|error| format!("Impossible de lire les informations de la vidéo : {error}"))?;
    let modified = metadata
        .modified()
        .ok()
        .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |duration| duration.as_nanos());
    Ok((metadata.len(), modified))
}

fn read_video_thumbnail(
    path: &Path,
    cache_dir: &Path,
    version: MediaVersion,
    seek_seconds: f64,
    check: &impl Fn() -> Result<(), String>,
) -> Result<PathBuf, String> {
    check()?;
    if !seek_seconds.is_finite() || seek_seconds < 0.0 {
        return Err("L’instant de miniature vidéo doit être un temps positif valide.".into());
    }
    let cache_path = cache_dir.join(video_thumbnail_cache_key_at(
        path,
        version.0,
        version.1,
        seek_seconds,
    ));
    if is_valid_cached_thumbnail(&cache_path) {
        return Ok(cache_path);
    }
    let _slot = VideoThumbnailSlot::acquire(std::slice::from_ref(&cache_path), check)?;
    if is_valid_cached_thumbnail(&cache_path) {
        return Ok(cache_path.clone());
    }

    fs::create_dir_all(cache_dir)
        .map_err(|error| format!("Impossible de créer le cache des miniatures : {error}"))?;
    let temp_path = video_thumbnail_temp_path(&cache_path);
    let frames = [(seek_seconds, temp_path)];
    let extraction = extract_video_frames_to_bmp(path, &frames, check).and_then(|_| {
        if video_thumbnail_source_version(path)? != version {
            return Err("La vidéo a changé pendant la création de la miniature.".into());
        }
        if !is_valid_cached_thumbnail(&frames[0].1) {
            return Err(format!(
                "FFmpeg n’a pas pu créer une miniature pour « {} ».",
                path.display()
            ));
        }
        publish_video_thumbnail(&frames[0].1, &cache_path)
    });
    if extraction.is_err() {
        let _ = fs::remove_file(&frames[0].1);
    }
    extraction?;
    Ok(cache_path.clone())
}

fn video_thumbnail_temp_path(cache_path: &Path) -> PathBuf {
    cache_path.with_file_name(format!(
        ".{}.{}.tmp.bmp",
        cache_path
            .file_stem()
            .and_then(|name| name.to_str())
            .unwrap_or("video-thumbnail"),
        Uuid::new_v4()
    ))
}

fn publish_video_thumbnail(temp_path: &Path, cache_path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    let published = replace_thumbnail_temp_file(temp_path, cache_path, false);
    #[cfg(not(windows))]
    let published = publish_thumbnail_temp_file(temp_path, cache_path);
    if let Err(error) = published {
        if is_valid_cached_thumbnail(cache_path) {
            let _ = fs::remove_file(temp_path);
            return Ok(());
        }
        return Err(format!("Impossible de publier la miniature : {error}"));
    }
    VIDEO_THUMBNAIL_WRITES.fetch_add(1, Ordering::Relaxed);
    Ok(())
}

fn probe_video_thumbnail_source(
    source: &Path,
    version: MediaVersion,
    check: &impl Fn() -> Result<(), String>,
) -> Result<VideoThumbnailSource, String> {
    if let Some(cached) = VIDEO_THUMBNAIL_SOURCES
        .lock()
        .ok()
        .and_then(|probes| probes.get(source).copied())
        .filter(|entry| entry.version == version)
    {
        return Ok(cached);
    }
    let probe = probe_av_streams_controlled(source, check)?;
    let mut streams = probe
        .streams
        .iter()
        .filter(|stream| stream.codec_type.as_deref() == Some("video"));
    let can_group = streams.next().is_some_and(|stream| {
        stream.disposition.attached_pic == 0
            && matches!(stream.codec_name.as_deref(), Some("h264" | "hevc"))
            && stream
                .width
                .zip(stream.height)
                .is_some_and(|(width, height)| u64::from(width) * u64::from(height) <= 1920 * 1080)
    }) && streams.next().is_none();
    let (_, metadata) = media_metadata(&probe)?;
    let cover_seek = metadata
        .as_ref()
        .and_then(|metadata| metadata.get("duration_seconds"))
        .and_then(Value::as_f64)
        .filter(|duration| duration.is_finite() && *duration > 0.0)
        .map_or(0.0, |duration| (duration * 0.1).min(5.0));
    let entry = VideoThumbnailSource {
        version,
        cover_seek,
        can_group,
    };
    if let Ok(mut probes) = VIDEO_THUMBNAIL_SOURCES.lock() {
        if probes.len() >= 128 {
            probes.clear();
        }
        probes.insert(source.to_owned(), entry);
    }
    Ok(entry)
}

fn prefill_video_thumbnail_group(
    source: &Path,
    cache_dir: &Path,
    version: MediaVersion,
    missing: &[(f64, PathBuf)],
    check: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    if !VIDEO_THUMBNAIL_WORK.can_group
        || !intelligence_settings::agent_memory_budget(false)
            .is_some_and(|bytes| bytes >= 2 * 1024_u64.pow(3))
    {
        return Ok(());
    }
    let cache_paths: Vec<_> = missing.iter().map(|(_, path)| path.clone()).collect();
    let _slot = VideoThumbnailSlot::acquire(&cache_paths, check)?;
    let mut unique = HashSet::new();
    let targets: Vec<_> = missing
        .iter()
        .filter(|(_, path)| unique.insert(path) && !is_valid_cached_thumbnail(path))
        .collect();
    if targets.len() < 2 || !probe_video_thumbnail_source(source, version, check)?.can_group {
        return Ok(());
    }
    fs::create_dir_all(cache_dir).map_err(|error| error.to_string())?;
    let frames: Vec<_> = targets
        .iter()
        .map(|(time, path)| (*time, video_thumbnail_temp_path(path)))
        .collect();
    let result = extract_video_frames_to_bmp(source, &frames, check);
    if result.is_ok() && video_thumbnail_source_version(source).ok() == Some(version) {
        for ((_, path), (_, temporary)) in targets.into_iter().zip(&frames) {
            if is_valid_cached_thumbnail(temporary) {
                // A failed publication will be retried by the ordinary per-frame path.
                let _ = publish_video_thumbnail(temporary, path);
            }
        }
    }
    for (_, temporary) in frames {
        let _ = fs::remove_file(temporary);
    }
    check()
}

fn create_video_thumbnail_cache(path: &Path, cache_dir: &Path) -> Result<PathBuf, String> {
    let version = video_thumbnail_source_version(path)?;
    let media = probe_video_thumbnail_source(path, version, &|| Ok(()))?;
    let result = read_video_thumbnail(path, cache_dir, version, media.cover_seek, &|| Ok(()));
    maybe_trim_video_thumbnails(cache_dir);
    result
}

fn maybe_trim_video_thumbnails(cache_dir: &Path) {
    if VIDEO_THUMBNAIL_WRITES.load(Ordering::Relaxed) < VIDEO_THUMBNAIL_TRIM_INTERVAL {
        return;
    }
    let Ok(_guard) = VIDEO_THUMBNAIL_TRIM.try_lock() else {
        return;
    };
    if VIDEO_THUMBNAIL_WRITES.load(Ordering::Relaxed) < VIDEO_THUMBNAIL_TRIM_INTERVAL {
        return;
    }
    VIDEO_THUMBNAIL_WRITES.swap(0, Ordering::Relaxed);
    trim_video_thumbnail_cache(cache_dir);
}

fn trim_video_thumbnail_cache(cache_dir: &Path) {
    let Ok(entries) = fs::read_dir(cache_dir) else {
        return;
    };
    let mut files = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let path = entry.path();
            let name = path.file_name()?.to_str()?;
            if !name.starts_with(VIDEO_THUMBNAIL_CACHE_VERSION) || !name.ends_with(".bmp") {
                return None;
            }
            let metadata = entry.metadata().ok()?;
            if !metadata.is_file() {
                return None;
            }
            Some((path, metadata.len(), metadata.modified().ok()))
        })
        .collect::<Vec<_>>();
    let mut total = files.iter().map(|(_, size, _)| *size).sum::<u64>();
    if total <= VIDEO_THUMBNAIL_CACHE_LIMIT_BYTES {
        return;
    }
    files.sort_by_key(|(_, _, modified)| *modified);
    for (path, size, _) in files {
        if total <= VIDEO_THUMBNAIL_CACHE_LIMIT_BYTES {
            break;
        }
        if fs::remove_file(path).is_ok() {
            total = total.saturating_sub(size);
        }
    }
}

#[tauri::command]
async fn get_image_thumbnail(
    app: tauri::AppHandle,
    path: String,
    session_id: String,
) -> Result<String, String> {
    let project_path = require_media_reference(&app, &session_id, &path)?;
    let cache_dir = store_path::dir(&app, "cache")?.join("media-thumbnails");
    let owner = app.clone();
    let thumbnail_path = tauri::async_runtime::spawn_blocking(move || {
        let source = canonical_image_thumbnail_source(
            Path::new(&path),
            project_path.as_deref().map(Path::new),
        )?;
        check_original_media_path(&owner, &source)?;
        create_image_thumbnail_cache(&source, &cache_dir)
    })
    .await
    .map_err(|error| format!("La création de la miniature a échoué : {error}"))??;
    generated_media_url(&app, &thumbnail_path, &session_id)
}

#[tauri::command]
async fn allow_image_preview(
    app: tauri::AppHandle,
    path: String,
    session_id: String,
) -> Result<String, String> {
    authorize_media_preview(app, MediaType::Image, path, session_id).await
}

#[tauri::command]
async fn get_video_thumbnail(
    app: tauri::AppHandle,
    path: String,
    session_id: String,
) -> Result<String, String> {
    let project_path = require_media_reference(&app, &session_id, &path)?;
    let cache_dir = store_path::dir(&app, "cache")?.join("media-thumbnails");
    let owner = app.clone();
    let thumbnail_path = tauri::async_runtime::spawn_blocking(move || {
        let source = canonical_video_thumbnail_source(
            Path::new(&path),
            project_path.as_deref().map(Path::new),
        )?;
        check_original_media_path(&owner, &source)?;
        create_video_thumbnail_cache(&source, &cache_dir)
    })
    .await
    .map_err(|error| format!("La création de la miniature a échoué : {error}"))??;
    generated_media_url(&app, &thumbnail_path, &session_id)
}

fn read_video_thumbnail_batch(
    source: &Path,
    cache_dir: &Path,
    times_seconds: Vec<f64>,
    allow_partial: bool,
    check: &impl Fn() -> Result<(), String>,
    mut ready: impl FnMut(usize, Option<&Path>) -> Result<(), String>,
) -> Result<Vec<Option<PathBuf>>, String> {
    let version = video_thumbnail_source_version(source)?;
    let paths = (|| {
        let mut paths = vec![None; times_seconds.len()];
        for (chunk, times) in times_seconds
            .chunks(VIDEO_THUMBNAIL_GROUP_LIMIT)
            .enumerate()
        {
            check()?;
            let mut missing = Vec::new();
            let mut positions = Vec::new();
            for (offset, &time) in times.iter().enumerate() {
                let index = chunk * VIDEO_THUMBNAIL_GROUP_LIMIT + offset;
                let path = cache_dir.join(video_thumbnail_cache_key_at(
                    source, version.0, version.1, time,
                ));
                if is_valid_cached_thumbnail(&path) {
                    check()?;
                    ready(index, Some(&path))?;
                    paths[index] = Some(path);
                } else {
                    missing.push((time, path));
                    positions.push(index);
                }
            }
            if missing.len() > 1 {
                // Optimistic: an unsupported source or a failed group still uses precise single seeks.
                let _ = prefill_video_thumbnail_group(source, cache_dir, version, &missing, check);
            }
            for ((time, _), index) in missing.into_iter().zip(positions) {
                check()?;
                let path = match read_video_thumbnail(source, cache_dir, version, time, check) {
                    Ok(path) => Some(path),
                    Err(_) if allow_partial => None,
                    Err(error) => return Err(error),
                };
                check()?;
                ready(index, path.as_deref())?;
                paths[index] = path;
            }
        }
        Ok(paths)
    })();
    maybe_trim_video_thumbnails(cache_dir);
    paths
}

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum VideoThumbnailEvent {
    Started,
    Frame { index: usize, path: Option<String> },
}

#[tauri::command]
fn cancel_video_thumbnails(
    webview: tauri::Webview,
    jobs: State<'_, MediaReadJobs>,
    request_id: String,
) {
    jobs.thumbnails.cancel(webview.label(), &request_id);
}

#[tauri::command]
async fn get_video_thumbnails(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    path: String,
    times_seconds: Vec<f64>,
    session_id: String,
    allow_partial: Option<bool>,
    request_id: Option<String>,
    on_thumbnail: Option<tauri::ipc::JavaScriptChannelId>,
    fingerprints: Option<bool>,
) -> Result<Vec<Option<String>>, String> {
    let project_path = require_media_reference(&app, &session_id, &path)?;
    if times_seconds.is_empty() || times_seconds.len() > VIDEO_THUMBNAIL_BATCH_LIMIT {
        return Err(format!(
            "Une requête de miniatures doit contenir entre 1 et {VIDEO_THUMBNAIL_BATCH_LIMIT} instants."
        ));
    }
    if times_seconds
        .iter()
        .any(|time| !time.is_finite() || *time < 0.0)
    {
        return Err("Un instant demandé pour la miniature vidéo est invalide.".into());
    }
    let cache_dir = store_path::dir(&app, "cache")?.join("media-thumbnails");
    let cancelled = Arc::new(AtomicBool::new(false));
    let jobs = app.state::<MediaReadJobs>();
    let job = jobs.thumbnails.start(
        request_id,
        webview.label(),
        &cancelled,
        "La file de miniatures est occupée.",
    )?;
    let on_thumbnail = on_thumbnail.map(|channel| channel.channel_on(webview));
    tauri::async_runtime::spawn_blocking(move || {
        let _job = job;
        let check = || check_media_read(&cancelled);
        if let Some(channel) = &on_thumbnail {
            channel
                .send(VideoThumbnailEvent::Started)
                .map_err(|error| error.to_string())?;
        }
        check()?;
        let source = canonical_video_thumbnail_source(
            Path::new(&path),
            project_path.as_deref().map(Path::new),
        )?;
        check_original_media_path(&app, &source)?;
        let mut urls = vec![None; times_seconds.len()];
        read_video_thumbnail_batch(
            &source,
            &cache_dir,
            times_seconds,
            allow_partial.unwrap_or(false),
            &check,
            |index, path| {
                let url = if fingerprints.unwrap_or(false) {
                    path.and_then(shot_fingerprint::thumbnail)
                } else {
                    path.map(|path| generated_media_url(&app, path, &session_id))
                        .transpose()?
                };
                if let Some(channel) = &on_thumbnail {
                    channel
                        .send(VideoThumbnailEvent::Frame {
                            index,
                            path: url.clone(),
                        })
                        .map_err(|error| error.to_string())?;
                }
                urls[index] = url;
                Ok(())
            },
        )?;
        Ok(urls)
    })
    .await
    .map_err(|error| format!("La création des miniatures a échoué : {error}"))?
}

#[tauri::command]
async fn get_project_thumbnail(
    app: tauri::AppHandle,
    path: String,
) -> Result<Option<String>, String> {
    let cache_dir = store_path::dir(&app, "cache")?.join("media-thumbnails");
    let owner = app.clone();
    let thumbnail_path = tauri::async_runtime::spawn_blocking(move || {
        let project_path = canonical_existing_project_path(Path::new(&path))?;
        let content = read_project_file(&project_path)
            .map_err(|error| format!("Impossible de lire le projet : {error}"))?;
        let mut document = decode_project_content(&content)?;
        if !has_media_approval(&owner, &document, &project_path) {
            return Ok(None);
        }
        update_media_missing(&mut document, &project_path);

        for media in document.media.iter().filter(|media| !media.missing) {
            let source = Path::new(&media.path);
            let thumbnail = match &media.media_type {
                MediaType::Image => canonical_image_thumbnail_source(source, Some(&project_path))
                    .and_then(|source| create_image_thumbnail_cache(&source, &cache_dir)),
                MediaType::Video => canonical_video_thumbnail_source(source, Some(&project_path))
                    .and_then(|source| create_video_thumbnail_cache(&source, &cache_dir)),
                MediaType::Audio => continue,
            };
            if let Ok(thumbnail_path) = thumbnail {
                return Ok::<Option<PathBuf>, String>(Some(thumbnail_path));
            }
        }
        Ok::<Option<PathBuf>, String>(None)
    })
    .await
    .map_err(|error| format!("La création de la miniature a échoué : {error}"))??;

    let Some(thumbnail_path) = thumbnail_path else {
        return Ok(None);
    };
    // The home screen can show a derived thumbnail without opening a session.
    media_server(&app)?
        .register(&generated_media_path(&thumbnail_path)?, None)
        .map(Some)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if let Some(code) = music_analysis::beat_this::worker_exit_code() {
        std::process::exit(code);
    }
    let context = tauri::generate_context!();
    let (context, media_server) = {
        let mut context = context;
        let server = media_server::MediaServer::bind().ok();
        if let Some((server, _)) = &server {
            let security = &mut context.config_mut().app.security;
            server.allow_in_csp(&mut security.csp);
            server.allow_in_csp(&mut security.dev_csp);
        }
        (context, server)
    };
    tauri::Builder::default()
        .manage(app_updates::AppUpdates::default())
        .manage(ProjectSessions::default())
        .manage(ExportJobs::default())
        .manage(ProxyJobs::default())
        .manage(MediaReadJobs::default())
        .manage(MusicJobs::default())
        .manage(ShotJobs::default())
        .manage(derush_consent::DerushConsent::default())
        .manage(semantic_search::SemanticJobs::default())
        .manage(semantic_search::LibraryMutation::default())
        .manage(local_agent::AgentState::default())
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event
                && window.state::<app_updates::AppUpdates>().installing()
            {
                api.prevent_close();
            }
            if matches!(event, tauri::WindowEvent::Destroyed) {
                if window.label() == "main" {
                    program_display::close_all(window.app_handle());
                }
                window.state::<ExportJobs>().cancel_owner(window.label());
                window.state::<ProxyJobs>().cancel_owner(window.label());
                window.state::<MediaReadJobs>().cancel_owner(window.label());
            }
        })
        .on_page_load(|webview, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                webview
                    .state::<ExportJobs>()
                    .cancel_owner(webview.window().label());
                webview
                    .state::<ProxyJobs>()
                    .cancel_owner(webview.window().label());
                webview
                    .state::<MediaReadJobs>()
                    .cancel_owner(webview.label());
            }
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(move |app| {
            if let Some(window) = app.get_webview_window("main") {
                app_updates::AppUpdates::register_profile(&window);
            }
            #[cfg(windows)]
            external_process::set_managed_media_root(store_path::dir(app.handle(), "local-data")?);
            if let Some((server, listener)) = media_server {
                server.serve(listener);
                app.manage(server);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            program_display::open_program_display,
            program_display::close_program_display,
            app_updates::app_update_status,
            app_updates::check_app_update,
            app_updates::download_app_update,
            app_updates::cancel_app_update,
            app_updates::apply_app_update,
            create_draft_session,
            create_project_at_path,
            demo_project::create_demo_project,
            create_project_from_document_at_path,
            open_project_at_path,
            save_project_session,
            save_project_recovery,
            list_project_recoveries,
            restore_project_recovery,
            discard_project_recovery,
            close_project_session,
            open_project_folder,
            open_recent_project_folder,
            remove_recent_project,
            trash_recent_project,
            create_project,
            list_projects,
            open_project,
            save_project,
            create_media_references,
            cancel_media_import,
            pick_session_media,
            media_relink::refresh_project_media,
            media_relink::pick_relink_folder,
            media_relink::verify_relink_media,
            media_relink::confirm_relink_media,
            media_relink::clear_relink_candidates,
            allow_video_preview,
            allow_audio_preview,
            playable_media_url,
            wave_recovery::recover_wave_copy,
            wave_recovery::find_recovered_wave_copy,
            allow_image_preview,
            get_image_thumbnail,
            get_video_thumbnail,
            get_video_thumbnails,
            cancel_video_thumbnails,
            get_audio_waveform,
            analyze_music,
            cancel_music_analysis,
            check_beat_this_installation,
            music_analysis::python::librosa_status,
            music_analysis::beat_this_present,
            media_dependencies::media_dependencies_status,
            intelligence_settings::read_intelligence_settings,
            analyze_video_shots,
            shot_analysis::list_indexed_sources,
            shot_analysis::authorize_derush_sources,
            derush_consent::read_derush_consent,
            derush_consent::derush_consent_ready,
            derush_consent::resolve_derush_consent,
            shot_analysis::set_derush_retired,
            shot_analysis::relink_derush_source,
            shot_analysis::remove_indexed_sources,
            semantic_search::semantic_model_status,
            wd_tagger::wd_tagger_status,
            visual_analysis::visual_tools_status,
            visual_analysis::visual_setup_status,
            semantic_search::run_semantic_job,
            semantic_search::cancel_semantic_job,
            local_agent::agent_status,
            local_agent::agent_runtime_status,
            local_agent::preload_agent,
            local_agent::unload_agent,
            local_agent::install_agent_pack,
            local_agent::remove_agent_pack,
            local_agent::start_agent,
            local_agent::stop_agent,
            local_agent::finish_agent,
            local_agent::agent_completion,
            local_agent::agent_frames,
            local_agent::shot_advice::review_shot,
            cancel_video_shots,
            pick_shot_folder,
            get_project_thumbnail,
            prepare_timeline_export,
            detect_h264_hardware,
            generate_proxy_video,
            cancel_proxy_video,
            cancel_timeline_export,
            timeline_export::exchange::export_editable_timeline,
            export_timeline_mp4
        ])
        .build(context)
        .expect("error while building tauri application")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                app.state::<ExportJobs>().shutdown();
                app.state::<ProxyJobs>().cancel_all();
                app.state::<MusicJobs>().cancel_all();
                app.state::<ShotJobs>().cancel_all();
                app.state::<semantic_search::SemanticJobs>().cancel_all();
                retire_idle_workers(app);
            }
        });
}

fn retire_idle_workers(app: &tauri::AppHandle) {
    analysis_worker::SEMANTIC.retire();
    analysis_worker::TAGGER.retire();
    analysis_worker::CUTS.retire();
    app.state::<local_agent::AgentState>().stop(None);
}

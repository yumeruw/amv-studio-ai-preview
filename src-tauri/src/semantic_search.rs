use std::{
    collections::{HashMap, HashSet},
    fmt::Write as _,
    fs,
    io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{Manager, ipc::Channel};

use crate::{
    export_process::{drain_bounded, run},
    semantic_model::{self as model, DIMENSIONS, Progress, Scratch},
    shot_analysis::{self, SemanticLayout, SemanticScene},
    wd_tagger,
};

pub(crate) const MAX_SCENES: usize = 4_096;
const MAX_MATCHES: usize = 2_000;
const MAX_STUDIO_SCORES: usize = 100_000;
const MAX_CACHE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_SAMPLE_BYTES: u64 = 512 * 1024 * 1024;
const CANCELLED: &str = "Tâche d’analyse ou d’installation annulée.";
static EMBEDDING_COUNTS: OnceLock<
    Mutex<HashMap<PathBuf, (u64, std::time::SystemTime, String, usize)>>,
> = OnceLock::new();

#[derive(Default)]
pub(crate) struct SemanticJobs(Mutex<Option<Job>>, Mutex<Option<FrameBatch>>);

#[derive(PartialEq, Eq)]
struct FrameBatchId {
    id: uuid::Uuid,
    owner: String,
    session: String,
}

struct FrameBatch {
    key: FrameBatchId,
    frames: SharedFrames,
}

#[derive(Default)]
pub(crate) struct LibraryMutation(pub(crate) Mutex<()>);

struct Job {
    id: uuid::Uuid,
    owner: String,
    stop: Arc<AtomicBool>,
}

impl SemanticJobs {
    pub(crate) fn is_active(&self) -> Result<bool, String> {
        Ok(self.0.lock().map_err(|error| error.to_string())?.is_some())
    }

    pub(crate) fn cancel_all(&self) {
        if let Ok(active) = self.0.lock() {
            if let Some(job) = active.as_ref() {
                job.stop.store(true, Ordering::Relaxed);
            }
        }
        self.clear_frames_if(|_| true);
    }

    fn with_frames<T>(
        &self,
        key: Option<FrameBatchId>,
        check: &impl Fn() -> Result<(), String>,
        work: impl FnOnce(Option<&mut SharedFrames>) -> T,
    ) -> T {
        let Some(key) = key else { return work(None) };
        let Ok(mut batch) = self.1.lock() else {
            return work(None);
        };
        if batch.as_ref().is_none_or(|batch| batch.key != key) {
            *batch = Some(FrameBatch {
                key,
                frames: SharedFrames::default(),
            });
        }
        let result = work(batch.as_mut().map(|batch| &mut batch.frames));
        if check().is_err() {
            *batch = None;
        }
        result
    }

    pub(crate) fn release_session_frames(&self, session: &str) {
        self.clear_frames_if(|key| key.session == session);
    }

    fn clear_frames_if(&self, matches: impl FnOnce(&FrameBatchId) -> bool) {
        // An active job drops its frames when its window or session disappears.
        if let Ok(mut batch) = self.1.try_lock()
            && batch.as_ref().is_some_and(|batch| matches(&batch.key))
        {
            *batch = None;
        }
    }
}

struct Reservation(tauri::AppHandle);
impl Drop for Reservation {
    fn drop(&mut self) {
        if let Ok(mut active) = self.0.state::<SemanticJobs>().0.lock() {
            *active = None;
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum Operation {
    Install,
    Uninstall,
    InstallCuda,
    UninstallCuda,
    InstallVisual,
    InstallLibrosa,
    InstallMedia,
    InstallCutsCpu,
    InstallCutsCuda,
    InstallTransnet,
    UninstallTransnet,
    ImportTransnet,
    InstallWd {
        variant: wd_tagger::Variant,
        #[serde(default)]
        activate_if_unset: bool,
    },
    UninstallWd {
        variant: wd_tagger::Variant,
    },
    SelectWd {
        variant: Option<wd_tagger::Variant>,
    },
    IndexWd {
        source: String,
        variant: wd_tagger::Variant,
        frame_batch: Option<uuid::Uuid>,
    },
    Index {
        source: String,
        frame_batch: Option<uuid::Uuid>,
    },
    ReleaseFrames {
        frame_batch: uuid::Uuid,
    },
    Text {
        query: String,
        sources: Option<Vec<String>>,
        filters: Option<Filters>,
        #[serde(default)]
        with_content: bool,
    },
    Similar {
        source: String,
        start_us: i64,
        filters: Option<Filters>,
    },
}

#[derive(Default, Deserialize)]
pub(crate) struct Filters {
    source_query: Option<String>,
    min_seconds: Option<f64>,
    min_intensity: Option<f32>,
    motion: Option<crate::visual_analysis::Motion>,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum Output {
    Dependencies,
    FramesReleased,
    Wd {
        status: wd_tagger::Status,
    },
    Model {
        status: model::ModelStatus,
    },
    Cuts {
        status: crate::visual_analysis::CutsStatus,
    },
    Indexed {
        count: usize,
        cached: bool,
    },
    Matches {
        scenes: Vec<Match>,
        indexed_sources: usize,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<&'static str>,
    },
}

#[derive(Serialize)]
pub(crate) struct Match {
    source: PathBuf,
    #[serde(flatten)]
    scene: SemanticScene,
    score: f32,
    #[serde(skip)]
    tag_match: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    content: Option<wd_tagger::Content>,
}

pub(crate) fn embedding_count(app: &tauri::AppHandle, source: &Path) -> usize {
    let Ok(root) = crate::test_paths::dir(app, "local-data") else {
        return 0;
    };
    let library = root.join("semantic-index");
    if !source_cache_path(&library, source).is_file() {
        return 0;
    }
    shot_analysis::semantic_source(app, source)
        .map_or(0, |layout| embedding_count_for_layout(&library, &layout))
}

pub(crate) fn embedding_count_for_layout(library: &Path, layout: &SemanticLayout) -> usize {
    let path = source_cache_path(library, &layout.source);
    let metadata = match fs::metadata(&path) {
        Ok(metadata) => metadata,
        Err(_) => return 0,
    };
    let Ok(modified) = metadata.modified() else {
        return 0;
    };
    if let Some(count) = EMBEDDING_COUNTS
        .get_or_init(Default::default)
        .lock()
        .ok()
        .and_then(|cache| {
            cache
                .get(&path)
                .filter(|(size, time, signature, _)| {
                    *size == metadata.len() && *time == modified && *signature == layout.signature
                })
                .map(|(_, _, _, count)| *count)
        })
    {
        return count;
    }
    let count = count_indexed_scenes(library, layout).unwrap_or(0);
    if let Ok(mut cache) = EMBEDDING_COUNTS.get_or_init(Default::default).lock() {
        if cache.len() >= 4096 {
            cache.clear();
        }
        cache.insert(
            path,
            (metadata.len(), modified, layout.signature.clone(), count),
        );
    }
    count
}

fn count_indexed_scenes(library: &Path, layout: &SemanticLayout) -> Option<usize> {
    if layout.scenes.len() > MAX_SCENES {
        return None;
    }
    let mut reader = BufReader::new(fs::File::open(cache_path(library, layout)).ok()?);
    let mut line = String::new();
    reader.by_ref().take(1024).read_line(&mut line).ok()?;
    if !line.ends_with('\n') || serde_json::from_str::<Header>(&line).ok()? != header(layout) {
        return None;
    }
    let mut buffer = [0_u8; DIMENSIONS * 4];
    let mut scenes = 0;
    for scene in &layout.scenes {
        let mut count = [0];
        reader.read_exact(&mut count).ok()?;
        if count[0] > 3 {
            return None;
        }
        for _ in 0..count[0] {
            reader.read_exact(&mut buffer).ok()?;
            model::decode_vector(&buffer).ok()?;
        }
        scenes += usize::from(count[0] as usize == sample_times(scene).len());
    }
    let mut trailing = [0];
    (reader.read(&mut trailing).ok()? == 0).then_some(scenes)
}

fn embedded_scene_count(embeddings: &Embeddings) -> usize {
    embeddings
        .iter()
        .filter(|vectors| !vectors.is_empty())
        .count()
}

#[tauri::command]
pub(crate) fn semantic_model_status(app: tauri::AppHandle) -> Result<model::ModelStatus, String> {
    Ok(model::status(&crate::test_paths::dir(&app, "local-data")?))
}

#[tauri::command]
pub(crate) fn cancel_semantic_job(
    window: tauri::WebviewWindow,
    request_id: String,
) -> Result<bool, String> {
    let id = uuid::Uuid::parse_str(&request_id).map_err(|e| e.to_string())?;
    let state = window.state::<SemanticJobs>();
    let active = state.0.lock().map_err(|e| e.to_string())?;
    if let Some(job) = active
        .as_ref()
        .filter(|job| job.id == id && job.owner == window.label())
    {
        job.stop.store(true, Ordering::Relaxed);
        return Ok(true);
    }
    Ok(false)
}

#[tauri::command]
pub(crate) async fn run_semantic_job(
    window: tauri::WebviewWindow,
    request_id: String,
    session_id: Option<String>,
    operation: Operation,
    on_progress: Channel<Progress>,
) -> Result<Output, String> {
    let _work = crate::app_updates::AppUpdates::begin_work(window.app_handle())?;
    let id = uuid::Uuid::parse_str(&request_id).map_err(|e| e.to_string())?;
    let owner = window.label().to_string();
    let app = window.app_handle().clone();
    let stop = Arc::new(AtomicBool::new(false));
    {
        let mutation = app.state::<LibraryMutation>();
        let _guard = mutation.0.lock().map_err(|e| e.to_string())?;
        let state = app.state::<SemanticJobs>();
        let mut active = state.0.lock().map_err(|e| e.to_string())?;
        if active.is_some() {
            return Err("Une analyse visuelle ou une installation est déjà en cours.".into());
        }
        *active = Some(Job {
            id,
            owner: owner.clone(),
            stop: stop.clone(),
        });
    }
    let reservation = Reservation(app.clone());
    tauri::async_runtime::spawn_blocking(move || {
        let _reservation = reservation;
        app.state::<crate::local_agent::AgentState>()
            .release_idle_cuda();
        let session_required = !matches!(
            operation,
            Operation::Install
                | Operation::Uninstall
                | Operation::InstallCuda
                | Operation::UninstallCuda
                | Operation::InstallVisual
                | Operation::InstallLibrosa
                | Operation::InstallMedia
                | Operation::InstallCutsCpu
                | Operation::InstallCutsCuda
                | Operation::InstallTransnet
                | Operation::UninstallTransnet
                | Operation::ImportTransnet
                | Operation::InstallWd { .. }
                | Operation::UninstallWd { .. }
                | Operation::SelectWd { .. }
                | Operation::ReleaseFrames { .. }
        );
        let check = || {
            if stop.load(Ordering::Relaxed) || app.get_webview_window(&owner).is_none() {
                return Err(CANCELLED.into());
            }
            if session_required {
                let sessions = app.state::<crate::ProjectSessions>();
                let sessions = sessions.sessions.lock().map_err(|e| e.to_string())?;
                if session_id
                    .as_ref()
                    .is_none_or(|id| !sessions.contains_key(id))
                {
                    return Err(CANCELLED.into());
                }
            }
            Ok(())
        };
        check()?;
        let root = crate::test_paths::dir(&app, "local-data")?;
        let cache = crate::test_paths::dir(&app, "cache")?;
        let library = root.join("semantic-index");
        let frame_key = |id| {
            session_id.as_ref().map(|session| FrameBatchId {
                id,
                owner: owner.clone(),
                session: session.clone(),
            })
        };
        match operation {
            Operation::InstallLibrosa | Operation::InstallMedia => {
                let report = |stage| {
                    let _ = on_progress.send(Progress {
                        stage,
                        completed: 0,
                        total: None,
                        device: None,
                    });
                };
                if matches!(operation, Operation::InstallLibrosa) {
                    crate::music_analysis::python::install(&root, &check, &report)?;
                } else {
                    crate::media_dependencies::install(&root, &check, &on_progress)?;
                }
                Ok(Output::Dependencies)
            }
            Operation::InstallWd {
                variant,
                activate_if_unset,
            } => {
                wd_tagger::install(&root, variant, &check, &on_progress)?;
                if activate_if_unset {
                    wd_tagger::select_if_unset(&root, variant)?;
                }
                Ok(Output::Wd {
                    status: wd_tagger::status(&root),
                })
            }
            Operation::UninstallWd { variant } => {
                wd_tagger::uninstall(&root, variant)?;
                Ok(Output::Wd {
                    status: wd_tagger::status(&root),
                })
            }
            Operation::SelectWd { variant } => {
                wd_tagger::select(&root, variant)?;
                Ok(Output::Wd {
                    status: wd_tagger::status(&root),
                })
            }
            Operation::ReleaseFrames { frame_batch } => {
                if let Some(key) = frame_key(frame_batch) {
                    app.state::<SemanticJobs>()
                        .clear_frames_if(|saved| *saved == key);
                }
                Ok(Output::FramesReleased)
            }
            Operation::IndexWd {
                source,
                variant,
                frame_batch,
            } => {
                crate::require_media_reference(
                    &app,
                    session_id.as_deref().ok_or(CANCELLED)?,
                    &source,
                )?;
                let source = crate::canonical_video_preview_path(Path::new(&source))?;
                if !session_id
                    .as_deref()
                    .is_some_and(|session| crate::media_is_authorized(&app, &source, session))
                {
                    return Err("La vidéo n’est pas autorisée pour l’aperçu.".into());
                }
                let layout = shot_analysis::semantic_source(&app, &source)?;
                let checkpoint = |rows: &wd_tagger::Rows| {
                    checkpoint_cancelled_model(
                        &app,
                        &owner,
                        session_id.as_deref(),
                        &stop,
                        &layout,
                        || {
                            if wd_tagger::can_checkpoint(&library, &layout, variant) {
                                wd_tagger::publish(&library, &layout, variant, rows)?;
                            }
                            Ok(())
                        },
                    )
                };
                let (rows, cached) = app.state::<SemanticJobs>().with_frames(
                    frame_batch.and_then(frame_key),
                    &check,
                    |shared| {
                        wd_tagger::analyze(
                            &root,
                            &cache,
                            &library,
                            &layout,
                            variant,
                            &check,
                            &on_progress,
                            shared,
                            Some(&checkpoint),
                        )
                    },
                )?;
                let mutation = app.state::<LibraryMutation>();
                let _guard = mutation.0.lock().map_err(|e| e.to_string())?;
                check()?;
                if shot_analysis::semantic_source(&app, &source)?.signature != layout.signature {
                    return Err("wdSourceChanged".into());
                }
                let count = rows.iter().flatten().count();
                let usable = cached
                    || count == layout.scenes.len()
                    || wd_tagger::can_checkpoint(&library, &layout, variant);
                if !cached && usable {
                    wd_tagger::publish(&library, &layout, variant, &rows)?;
                }
                Ok(Output::Indexed {
                    count: if usable { count } else { 0 },
                    cached,
                })
            }
            Operation::Install => {
                model::install(&root, &check, &on_progress)?;
                Ok(Output::Model {
                    status: model::status(&root),
                })
            }
            Operation::Uninstall => {
                model::uninstall(&root)?;
                Ok(Output::Model {
                    status: model::status(&root),
                })
            }
            Operation::InstallCuda => {
                model::install_cuda(&root, &check, on_progress)?;
                Ok(Output::Model {
                    status: model::status(&root),
                })
            }
            Operation::UninstallCuda => {
                model::uninstall_cuda(&root)?;
                Ok(Output::Model {
                    status: model::status(&root),
                })
            }
            Operation::InstallVisual
            | Operation::InstallCutsCpu
            | Operation::InstallCutsCuda
            | Operation::InstallTransnet
            | Operation::UninstallTransnet
            | Operation::ImportTransnet => {
                use crate::{ai_torch_runtime as torch, visual_analysis as visual};
                let _ = on_progress.send(Progress {
                    stage: "runtime",
                    completed: 0,
                    total: None,
                    device: None,
                });
                match operation {
                    Operation::InstallVisual => visual::install(&root, &check)?,
                    Operation::InstallCutsCpu | Operation::InstallCutsCuda => {
                        if !visual::supported_hybrid() {
                            return Err(
                                "Ce build ne prend pas en charge le pack privé TransNetV2.".into(),
                            );
                        }
                        let backend = if matches!(operation, Operation::InstallCutsCuda) {
                            torch::Backend::Cuda
                        } else {
                            torch::Backend::Cpu
                        };
                        torch::install_for_cuts(&root, backend, &check)?;
                    }
                    Operation::InstallTransnet => {
                        visual::install_weights(&root, &check, &on_progress)?
                    }
                    Operation::UninstallTransnet => visual::uninstall_weights(&root, &check)?,
                    Operation::ImportTransnet => {
                        use tauri_plugin_dialog::DialogExt;
                        let picker = window
                            .dialog()
                            .file()
                            .set_parent(&window)
                            .add_filter("Poids TransNetV2", &["safetensors"]);
                        let picker = if let Some(test_root) = crate::test_paths::root() {
                            picker.set_directory(test_root)
                        } else {
                            picker
                        };
                        let file = picker.blocking_pick_file();
                        if let Some(file) = file {
                            let path = file.into_path().map_err(|e| e.to_string())?;
                            visual::import_weights(&root, &path, &check)?;
                        }
                    }
                    _ => unreachable!(),
                }
                check()?;
                Ok(Output::Cuts {
                    status: visual::status(&root, &check),
                })
            }
            Operation::Index {
                source,
                frame_batch,
            } => {
                crate::require_media_reference(
                    &app,
                    session_id.as_deref().ok_or(CANCELLED)?,
                    &source,
                )?;
                let source = crate::canonical_video_preview_path(Path::new(&source))?;
                if !session_id
                    .as_deref()
                    .is_some_and(|session| crate::media_is_authorized(&app, &source, session))
                {
                    return Err("La vidéo n’est pas autorisée pour l’aperçu.".into());
                }
                let layout = shot_analysis::semantic_source(&app, &source)?;
                let checkpoint = |embeddings: &Embeddings| {
                    checkpoint_cancelled_model(
                        &app,
                        &owner,
                        session_id.as_deref(),
                        &stop,
                        &layout,
                        || {
                            if can_checkpoint(&library, &layout) {
                                publish(&library, &layout, embeddings)?;
                            }
                            Ok(())
                        },
                    )
                };
                let (embeddings, cached) = app.state::<SemanticJobs>().with_frames(
                    frame_batch.and_then(frame_key),
                    &check,
                    |shared| {
                        index(
                            &root,
                            &cache,
                            &library,
                            &layout,
                            &check,
                            on_progress,
                            shared,
                            Some(&checkpoint),
                        )
                    },
                )?;
                let count = embedded_scene_count(&embeddings);
                let usable = {
                    check()?;
                    let mutation = app.state::<LibraryMutation>();
                    let _guard = mutation.0.lock().map_err(|e| e.to_string())?;
                    check()?;
                    if shot_analysis::semantic_source(&app, &source)?.signature != layout.signature
                    {
                        return Err("Les coupes ou le média ont changé pendant l’analyse.".into());
                    }
                    let usable =
                        cached || count == layout.scenes.len() || can_checkpoint(&library, &layout);
                    if !cached && usable {
                        publish(&library, &layout, &embeddings)?;
                    }
                    usable
                };
                Ok(Output::Indexed {
                    count: if usable { count } else { 0 },
                    cached,
                })
            }
            Operation::Text {
                query,
                sources,
                filters,
                with_content,
            } => {
                let query = query.trim();
                if query.is_empty() || query.chars().count() > 400 {
                    return Err("Saisissez une description de 1 à 400 caractères.".into());
                }
                let limit = if sources.is_some() && !with_content {
                    MAX_STUDIO_SCORES
                } else {
                    MAX_MATCHES
                };
                let sources = sources.map(|sources| sources.into_iter().collect::<HashSet<_>>());
                let tags = with_content.then(|| wd_tagger::selected(&root)).flatten();
                let words = tags.map(|variant| (wd_tagger::search_words(query), variant));
                let vectors = if !with_content || model::is_available(&root) {
                    let scratch = Scratch::new(&cache)?;
                    model::infer(&root, &scratch.0, "text", &query, 1, &check, on_progress)?
                } else {
                    Vec::new()
                };
                search(
                    &app,
                    session_id.as_deref().ok_or(CANCELLED)?,
                    &library,
                    &vectors,
                    sources.as_ref(),
                    filters.unwrap_or_default(),
                    None,
                    limit,
                    words
                        .as_ref()
                        .map(|(query, variant)| (query.as_str(), *variant)),
                    &check,
                )
            }
            Operation::Similar {
                source,
                start_us,
                filters,
            } => {
                crate::require_media_reference(
                    &app,
                    session_id.as_deref().ok_or(CANCELLED)?,
                    &source,
                )?;
                let layout = shot_analysis::semantic_source(&app, Path::new(&source))?;
                let embeddings = read_index(&library, &layout)
                    .ok_or("Indexe d’abord le contenu de cette vidéo.")?;
                let query = layout
                    .scenes
                    .iter()
                    .zip(embeddings)
                    .find(|(scene, _)| scene.start_us == start_us)
                    .map(|(_, vectors)| vectors)
                    .filter(|vectors| !vectors.is_empty())
                    .ok_or("Ce plan n’a pas d’empreinte visuelle.")?;
                search(
                    &app,
                    session_id.as_deref().ok_or(CANCELLED)?,
                    &library,
                    &query,
                    None,
                    filters.unwrap_or_default(),
                    Some((&layout.source, start_us)),
                    MAX_MATCHES,
                    None,
                    &check,
                )
            }
        }
    })
    .await
    .map_err(|e| format!("La tâche d’analyse visuelle s’est interrompue : {e}"))?
}

fn checkpoint_cancelled_model(
    app: &tauri::AppHandle,
    owner: &str,
    session: Option<&str>,
    stop: &AtomicBool,
    layout: &SemanticLayout,
    publish: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    if !stop.load(Ordering::Relaxed) || app.get_webview_window(owner).is_none() {
        return Ok(());
    }
    let (Some(session), Some(source)) = (session, layout.source.to_str()) else {
        return Ok(());
    };
    let mutation = app.state::<LibraryMutation>();
    let _guard = mutation.0.lock().map_err(|e| e.to_string())?;
    if crate::require_media_reference(app, session, source).is_ok()
        && crate::media_is_authorized(app, &layout.source, session)
        && shot_analysis::semantic_source(app, &layout.source)
            .is_ok_and(|latest| latest.signature == layout.signature)
    {
        publish()?;
    }
    Ok(())
}

fn cache_path(library: &Path, layout: &SemanticLayout) -> PathBuf {
    source_cache_path(library, &layout.source)
}

pub(crate) fn source_cache_path(library: &Path, source: &Path) -> PathBuf {
    let key = Sha256::digest(source.as_os_str().as_encoded_bytes());
    library.join(format!("{key:x}.amvsemantic"))
}

#[derive(Deserialize, Serialize, PartialEq)]
struct Header {
    revision: u32,
    model: String,
    signature: String,
    count: usize,
}

fn header(layout: &SemanticLayout) -> Header {
    Header {
        revision: model::INDEX_REVISION,
        model: model::model().revision,
        signature: layout.signature.clone(),
        count: layout.scenes.len(),
    }
}

pub(crate) fn can_checkpoint(library: &Path, layout: &SemanticLayout) -> bool {
    let existing = (|| {
        let file = fs::File::open(cache_path(library, layout)).ok()?;
        let mut line = String::new();
        BufReader::new(file).take(1024).read_line(&mut line).ok()?;
        if !line.ends_with('\n') {
            return None;
        }
        serde_json::from_str::<Header>(&line).ok()
    })();
    existing.is_none_or(|header| header.count == 0 || header.signature == layout.signature)
}

type Embeddings = Vec<Vec<Vec<f32>>>;

fn read_index(library: &Path, layout: &SemanticLayout) -> Option<Embeddings> {
    if layout.scenes.len() > MAX_SCENES {
        return None;
    }
    let mut reader = BufReader::new(fs::File::open(cache_path(library, layout)).ok()?);
    let mut line = String::new();
    reader.by_ref().take(1024).read_line(&mut line).ok()?;
    if !line.ends_with('\n') || serde_json::from_str::<Header>(&line).ok()? != header(layout) {
        return None;
    }
    let mut buffer = [0_u8; DIMENSIONS * 4];
    let mut embeddings = Vec::with_capacity(layout.scenes.len());
    for scene in &layout.scenes {
        let mut count = [0];
        reader.read_exact(&mut count).ok()?;
        if count[0] > 3 {
            return None;
        }
        let mut vectors = Vec::with_capacity(count[0] as usize);
        for _ in 0..count[0] {
            reader.read_exact(&mut buffer).ok()?;
            vectors.push(model::decode_vector(&buffer).ok()?);
        }
        if vectors.len() != sample_times(scene).len() {
            vectors.clear();
        }
        embeddings.push(vectors);
    }
    (reader.read(&mut [0]).ok()? == 0).then_some(embeddings)
}

pub(crate) fn publish(
    library: &Path,
    layout: &SemanticLayout,
    embeddings: &Embeddings,
) -> Result<(), String> {
    let started = std::time::Instant::now();
    let destination = cache_path(library, layout);
    let scratch = Scratch::new(library)?;
    let path = scratch.0.join("verified");
    let write = || -> std::io::Result<()> {
        let mut writer = BufWriter::new(fs::File::create(&path)?);
        serde_json::to_writer(&mut writer, &header(layout))?;
        writer.write_all(b"\n")?;
        for vectors in embeddings {
            writer.write_all(&[vectors.len() as u8])?;
            for vector in vectors {
                for value in vector {
                    writer.write_all(&value.to_le_bytes())?;
                }
            }
        }
        writer.flush()?;
        writer.get_ref().sync_all()?;
        let size = writer.get_ref().metadata()?.len();
        drop(writer);
        let used = fs::read_dir(library)?
            .filter_map(Result::ok)
            .filter(|entry| {
                let file = entry.path();
                file != destination && file.extension().is_some_and(|ext| ext == "amvsemantic")
            })
            .filter_map(|entry| entry.metadata().ok())
            .fold(size, |sum, metadata| sum.saturating_add(metadata.len()));
        if used > MAX_CACHE_BYTES {
            return Err(std::io::Error::other(
                "La bibliothèque sémantique a atteint sa limite de stockage.",
            ));
        }
        let staged = fs::canonicalize(&path)?;
        let destination = fs::canonicalize(library)?.join(destination.file_name().unwrap());
        crate::publish_thumbnail_temp_file(&staged, &destination)
    };
    let result =
        write().map_err(|error| format!("Impossible d’enregistrer l’index sémantique : {error}"));
    crate::analysis_worker::profile("SigLIP 2 · écriture du cache", started);
    result
}

fn sample_times(scene: &SemanticScene) -> Vec<i64> {
    let duration = scene.end_us - scene.start_us;
    if duration < 400_000 {
        return vec![scene.start_us];
    }
    if duration < 4_000_000 {
        return vec![scene.start_us + duration / 2];
    }
    [2, 5, 8]
        .map(|part| scene.start_us + duration * part / 10)
        .to_vec()
}

const MAX_EXTRACTION_BATCH: usize = 3;
const MAX_WINDOW_SAMPLES: usize = 24;
const MAX_WINDOW_US: i64 = 32_000_000;
const MAX_SAMPLE_GAP_US: i64 = 3_000_000;
const MIN_WINDOW_SAMPLES: usize = 6;
// Device initialization dominates short windows. Keep headroom for the
// decoder surfaces and the driver while the application and its models run.
const MIN_NVDEC_WINDOW_US: i64 = 10_000_000;
const MIN_NVDEC_RAM: u64 = 4 * 1024_u64.pow(3);

pub(crate) fn extraction_batch_size() -> usize {
    if std::thread::available_parallelism().is_ok_and(|count| count.get() >= 8)
        && crate::intelligence_settings::available_ram()
            .is_some_and(|bytes| bytes >= 2 * 1024_u64.pow(3))
    {
        MAX_EXTRACTION_BATCH
    } else {
        1
    }
}

// JPEG readers interpret YCbCr using the full-range BT.601 matrix.
const JPEG_SCALE: &str = "scale=w='min(512,iw)':h='min(512,ih)':force_original_aspect_ratio=decrease:out_range=full:out_color_matrix=bt601";

struct FrameRequest {
    scene: usize,
    sample: usize,
    start_us: i64,
    time: i64,
    end_us: i64,
    name: String,
}

fn window_supported(source: &Path, check: &impl Fn() -> Result<(), String>) -> bool {
    let Ok(mut probe) = crate::external_process::media_command("ffprobe") else {
        return false;
    };
    probe.args(["-v", "error"])
        .args(shot_analysis::INPUT_OPTIONS)
        .args([
            "-select_streams", "V:0", "-show_entries",
            "stream=codec_name,pix_fmt,width,height,field_order:stream_side_data=rotation:format=start_time",
            "-of", "json", "-i",
        ])
        .arg(source);
    let started = Instant::now();
    let result = run(
        &mut probe,
        "FFprobe (images sémantiques)",
        Some(Duration::from_secs(5)),
        check,
        |pipe| {
            let (bytes, truncated) = drain_bounded(pipe, 8192)?;
            if truncated {
                return Err(std::io::Error::other(
                    "Métadonnées vidéo trop volumineuses.",
                ));
            }
            serde_json::from_slice::<serde_json::Value>(&bytes).map_err(std::io::Error::other)
        },
    );
    crate::analysis_worker::profile("FFprobe · extraction visuelle", started);
    result.is_ok_and(|info| {
        let video = &info["streams"][0];
        info["format"]["start_time"]
            .as_str()
            .and_then(|time| time.parse::<f64>().ok())
            == Some(0.0)
            && matches!(video["codec_name"].as_str(), Some("h264" | "hevc"))
            && video["pix_fmt"] == "yuv420p"
            && video["field_order"] == "progressive"
            && video["side_data_list"].is_null()
            && video["width"]
                .as_u64()
                .is_some_and(|width| (1..=1920).contains(&width))
            && video["height"]
                .as_u64()
                .is_some_and(|height| (1..=1080).contains(&height))
    })
}

fn extract_window(
    program: &Path,
    source: &Path,
    scratch: &Path,
    requests: &[&FrameRequest],
    nvdec: bool,
    check: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    let mut ffmpeg = crate::external_process::background_command(program);
    ffmpeg.args([
        "-nostdin",
        "-v",
        "error",
        "-xerror",
        "-filter_complex_threads",
        "1",
        "-copyts",
        "-start_at_zero",
        "-threads",
        "4",
        "-hwaccel",
        if nvdec { "cuda" } else { "none" },
    ]);
    if nvdec {
        ffmpeg.args(["-hwaccel_output_format", "cuda"]);
    }
    ffmpeg
        .args(shot_analysis::INPUT_OPTIONS)
        .arg("-ss")
        .arg(format!("{:.6}", requests[0].time as f64 / 1e6))
        .arg("-i")
        .arg(source);

    // Keep source PTS in each branch. The split shares decoded frames, and only
    // the branches whose requested timestamp has arrived send frames to MJPEG.
    let mut graph = format!("[0:V:0]split={}", requests.len());
    for input in 0..requests.len() {
        let _ = write!(graph, "[i{input}]");
    }
    for (input, request) in requests.iter().enumerate() {
        let download = if nvdec {
            // Use the same planar input as the CPU decoder for JPEG scaling.
            "hwdownload,format=nv12,format=yuv420p,"
        } else {
            ""
        };
        let _ = write!(
            graph,
            ";[i{input}]trim=start={:.6}:end={:.6},{download}{JPEG_SCALE}[o{input}]",
            request.time as f64 / 1e6,
            request.end_us as f64 / 1e6
        );
    }
    ffmpeg.arg("-filter_complex").arg(graph);
    for (input, request) in requests.iter().enumerate() {
        ffmpeg
            .arg("-map")
            .arg(format!("[o{input}]"))
            .args(["-fps_mode", "passthrough"]);
        jpeg_output(&mut ffmpeg, &scratch.join(&request.name));
    }
    run(
        &mut ffmpeg,
        "FFmpeg (fenêtre visuelle)",
        Some(Duration::from_secs(20)),
        check,
        |pipe| drain_bounded(pipe, 0).map(|_| ()),
    )
}

fn jpeg_output(ffmpeg: &mut std::process::Command, path: &Path) {
    ffmpeg
        .args([
            "-frames:v",
            "1",
            "-c:v",
            "mjpeg",
            "-pix_fmt",
            "yuvj444p",
            "-color_range",
            "pc",
            "-q:v",
            "3",
            "-threads:v",
            "1",
            "-f",
            "image2",
            "-update",
            "1",
            "-n",
        ])
        .arg(path);
}

fn extract_batch(
    program: &Path,
    source: &Path,
    scratch: &Path,
    requests: &[&FrameRequest],
    check: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    let mut ffmpeg = crate::external_process::background_command(program);
    ffmpeg.args(["-nostdin", "-v", "error", "-xerror", "-filter_threads", "1"]);
    for request in requests {
        ffmpeg
            .args(["-hwaccel", "none", "-threads", "2"])
            .args(shot_analysis::INPUT_OPTIONS)
            .arg("-ss")
            .arg(format!("{:.6}", request.time as f64 / 1e6))
            .arg("-i")
            .arg(source);
    }
    for (input, request) in requests.iter().enumerate() {
        ffmpeg
            .arg("-map")
            .arg(format!("{input}:V:0"))
            .args(["-an", "-sn", "-dn", "-t"])
            .arg(format!(
                "{:.6}",
                (request.end_us - request.time) as f64 / 1e6
            ))
            .args(["-vf", JPEG_SCALE]);
        jpeg_output(&mut ffmpeg, &scratch.join(&request.name));
    }
    run(
        &mut ffmpeg,
        "FFmpeg (image sémantique)",
        Some(Duration::from_secs(20)),
        check,
        |pipe| drain_bounded(pipe, 0).map(|_| ()),
    )
}

fn jpeg_size(path: &Path) -> Option<u64> {
    let mut file = fs::File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    let mut marker = [0; 2];
    file.read_exact(&mut marker).ok()?;
    if size < 4 || marker != [0xff, 0xd8] {
        return None;
    }
    file.seek(SeekFrom::End(-2)).ok()?;
    file.read_exact(&mut marker).ok()?;
    (marker == [0xff, 0xd9]).then_some(size)
}

const MAX_SHARED_JPEG_BYTES: usize = 64 * 1024 * 1024;
const MAX_SHARED_JPEGS: usize = 8_192;

#[derive(Default)]
pub(crate) struct SharedFrames {
    sources: HashMap<PathBuf, SavedFrames>,
    bytes: usize,
    images: usize,
}

struct SavedFrames {
    signature: String,
    images: HashMap<(usize, i64), Vec<u8>>,
}

pub(crate) enum FrameReuse<'a> {
    Save(&'a mut SharedFrames),
    Take(&'a mut SharedFrames),
    None,
}

impl SharedFrames {
    fn take(&mut self, layout: &SemanticLayout) -> Option<SavedFrames> {
        let saved = self.sources.remove(&layout.source)?;
        self.bytes -= saved.images.values().map(Vec::len).sum::<usize>();
        self.images -= saved.images.len();
        (saved.signature == layout.signature).then_some(saved)
    }
}

pub(crate) fn extract_frames(
    layout: &SemanticLayout,
    scratch: &Path,
    check: &impl Fn() -> Result<(), String>,
    progress: &Channel<Progress>,
    batch_size: usize,
    mut reuse: FrameReuse<'_>,
    samples: impl Fn(usize, &SemanticScene) -> Vec<i64>,
) -> Result<(Vec<usize>, Vec<String>), String> {
    let ffmpeg = crate::external_process::media_program("ffmpeg")?;
    let total = layout.scenes.len() as u64;
    let mut frames = vec![Vec::new(); layout.scenes.len()];
    let mut expected = Vec::with_capacity(layout.scenes.len());
    let mut pending = Vec::new();
    for (index, scene) in layout.scenes.iter().enumerate() {
        let times = samples(index, scene);
        expected.push(times.len());
        pending.extend(
            times
                .into_iter()
                .enumerate()
                .map(|(sample, time)| FrameRequest {
                    scene: index,
                    sample,
                    start_us: scene.start_us,
                    time,
                    end_us: scene.end_us,
                    name: format!("{index}-{sample}.jpg"),
                }),
        );
    }
    let report = |completed| {
        let _ = progress.send(Progress {
            stage: "frames",
            completed,
            total: Some(total),
            device: None,
        });
    };
    report(0);
    let mut first_error = None;
    let mut sample_bytes = 0_u64;
    let mut processes = 0;
    let mut retries = 0;
    let mut windows = 0;
    let mut gpu_windows = 0;
    let mut reused = 0;
    let mut saved_bytes = 0;
    let mut decode_time = Duration::ZERO;
    let mut disk_time = Duration::ZERO;
    let started = Instant::now();
    let mut saved = SavedFrames {
        signature: layout.signature.clone(),
        images: HashMap::new(),
    };
    match &mut reuse {
        FrameReuse::Save(shared) => {
            shared.take(layout);
        }
        FrameReuse::Take(shared) => {
            if let Some(mut previous) = shared.take(layout) {
                let tick = Instant::now();
                for request in &pending {
                    check()?;
                    if let Some(bytes) = previous.images.remove(&(request.scene, request.time)) {
                        let path = scratch.join(&request.name);
                        if fs::write(&path, &bytes).is_ok() {
                            sample_bytes += bytes.len() as u64;
                            frames[request.scene].push((request.sample, request.name.clone()));
                            reused += 1;
                        } else {
                            let _ = fs::remove_file(path);
                        }
                    }
                }
                disk_time += tick.elapsed();
            }
        }
        FrameReuse::None => {}
    }
    let requested = pending.len();
    if reused > 0 {
        pending.retain(|request| {
            !frames[request.scene]
                .iter()
                .any(|(sample, _)| *sample == request.sample)
        });
    }
    #[cfg(test)]
    let batch_windows = std::env::var_os("AMV_DERUSH_LEGACY").is_none();
    #[cfg(not(test))]
    let batch_windows = true;
    let mut use_windows = batch_windows
        && batch_size > 1
        && pending.len() >= MIN_WINDOW_SAMPLES
        && window_supported(&layout.source, check);
    let mut nvdec = layout.prefer_nvdec
        && crate::intelligence_settings::available_ram().is_some_and(|ram| ram >= MIN_NVDEC_RAM);
    let mut remaining = pending.as_slice();
    while !remaining.is_empty() {
        check()?;
        let mut window_len = 0;
        if use_windows {
            window_len = 1 + remaining
                .windows(2)
                .take(MAX_WINDOW_SAMPLES - 1)
                .take_while(|pair| {
                    pair[1].time >= pair[0].time
                        && pair[1].time - pair[0].time <= MAX_SAMPLE_GAP_US
                        && pair[1].time - remaining[0].time <= MAX_WINDOW_US
                })
                .count();
        }
        let window = window_len >= MIN_WINDOW_SAMPLES;
        let len = if window {
            window_len
        } else {
            batch_size.max(1).min(remaining.len())
        };
        let (group, rest) = remaining.split_at(len);
        remaining = rest;
        let requests: Vec<_> = group.iter().collect();
        let tick = Instant::now();
        let mut shared_decode = false;
        if window {
            if nvdec && group[len - 1].time - group[0].time >= MIN_NVDEC_WINDOW_US {
                processes += 1;
                shared_decode =
                    extract_window(&ffmpeg, &layout.source, scratch, &requests, true, check)
                        .is_ok();
                check()?;
                if shared_decode {
                    gpu_windows += 1;
                } else {
                    nvdec = false;
                    retries += 1;
                    clear_window(scratch, &requests)?;
                }
            }
            if !shared_decode {
                processes += 1;
                shared_decode =
                    extract_window(&ffmpeg, &layout.source, scratch, &requests, false, check)
                        .is_ok();
                check()?;
                if !shared_decode {
                    use_windows = false;
                    retries += 1;
                    clear_window(scratch, &requests)?;
                }
            }
            windows += usize::from(shared_decode);
        }
        let mut retry = shared_decode;
        if !shared_decode {
            for batch in requests.chunks(batch_size.max(1)) {
                processes += 1;
                if let Err(error) = extract_batch(&ffmpeg, &layout.source, scratch, batch, check) {
                    first_error.get_or_insert(error);
                    retry |= batch.len() > 1;
                }
                check()?;
            }
        }
        decode_time += tick.elapsed();
        for request in group {
            let tick = Instant::now();
            let path = scratch.join(&request.name);
            let mut size = jpeg_size(&path);
            disk_time += tick.elapsed();
            if size.is_none() && retry {
                if path.exists() {
                    fs::remove_file(&path).map_err(|error| error.to_string())?;
                }
                processes += 1;
                retries += 1;
                let tick = Instant::now();
                let result = extract_batch(&ffmpeg, &layout.source, scratch, &[request], check);
                decode_time += tick.elapsed();
                check()?;
                if let Err(error) = result {
                    first_error.get_or_insert(error);
                }
                size = jpeg_size(&path);
            }
            // A one-frame shot can still be on screen at its midpoint even
            // when the next decoded frame falls outside its time bounds.
            if size.is_none() && expected[request.scene] == 1 && request.time > request.start_us {
                if path.exists() {
                    fs::remove_file(&path).map_err(|error| error.to_string())?;
                }
                let fallback = FrameRequest {
                    time: request.start_us,
                    name: request.name.clone(),
                    ..*request
                };
                processes += 1;
                retries += 1;
                let tick = Instant::now();
                let result = extract_batch(&ffmpeg, &layout.source, scratch, &[&fallback], check);
                decode_time += tick.elapsed();
                check()?;
                if let Err(error) = result {
                    first_error.get_or_insert(error);
                }
                size = jpeg_size(&path);
            } else if let (Some(size), FrameReuse::Save(shared)) = (size, &reuse) {
                let tick = Instant::now();
                if shared.bytes + saved_bytes + size as usize <= MAX_SHARED_JPEG_BYTES
                    && shared.images + saved.images.len() < MAX_SHARED_JPEGS
                    && sample_times(&layout.scenes[request.scene]).contains(&request.time)
                    && let Ok(bytes) = fs::read(&path)
                    && bytes.len() as u64 == size
                {
                    saved_bytes += bytes.len();
                    saved.images.insert((request.scene, request.time), bytes);
                }
                disk_time += tick.elapsed();
            }
            if let Some(size) = size {
                sample_bytes = sample_bytes.saturating_add(size);
                if sample_bytes > MAX_SAMPLE_BYTES {
                    return Err(
                        "Les images temporaires dépassent la limite de 512 Mio pour cette source."
                            .into(),
                    );
                }
                frames[request.scene].push((request.sample, request.name.clone()));
            }
        }
        if let Some(request) = group.last() {
            report(request.scene as u64);
        }
    }
    report(total);
    let sizes: Vec<_> = frames
        .iter()
        .zip(expected)
        .map(|(frames, expected)| {
            if frames.len() == expected {
                expected
            } else {
                0
            }
        })
        .collect();
    let images: Vec<_> = frames
        .into_iter()
        .zip(&sizes)
        .flat_map(|(mut frames, size)| {
            frames.sort_unstable_by_key(|(sample, _)| *sample);
            frames.into_iter().take(*size).map(|(_, name)| name)
        })
        .collect();
    crate::analysis_worker::profile(
        &format!(
            "Extraction · {} images retenues sur {requested}, {reused} partagées · {processes} processus · {windows} fenêtres dont {gpu_windows} NVDEC · {retries} reprises · FFmpeg {:.3} s · fichiers {:.3} s · JPEG {:.1} Mio",
            images.len(),
            decode_time.as_secs_f64(),
            disk_time.as_secs_f64(),
            sample_bytes as f64 / 1024.0_f64.powi(2),
        ),
        started,
    );
    if images.is_empty()
        && let Some(error) = first_error
    {
        return Err(error);
    }
    if let FrameReuse::Save(shared) = reuse
        && !saved.images.is_empty()
    {
        shared.bytes += saved_bytes;
        shared.images += saved.images.len();
        shared.sources.insert(layout.source.clone(), saved);
    }
    Ok((sizes, images))
}

fn clear_window(scratch: &Path, requests: &[&FrameRequest]) -> Result<(), String> {
    for request in requests {
        match fs::remove_file(scratch.join(&request.name)) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(())
}

pub(crate) fn index(
    root: &Path,
    cache: &Path,
    library: &Path,
    layout: &SemanticLayout,
    check: &(impl Fn() -> Result<(), String> + Sync),
    progress: Channel<Progress>,
    shared: Option<&mut SharedFrames>,
    checkpoint: Option<&dyn Fn(&Embeddings) -> Result<(), String>>,
) -> Result<(Embeddings, bool), String> {
    let started = std::time::Instant::now();
    let mut embeddings =
        read_index(library, layout).unwrap_or_else(|| vec![vec![]; layout.scenes.len()]);
    crate::analysis_worker::profile("SigLIP 2 · lecture du cache", started);
    if embeddings.iter().all(|vectors| !vectors.is_empty()) {
        return Ok((embeddings, true));
    }
    if layout.scenes.len() > MAX_SCENES {
        return Err(format!(
            "Cette source dépasse la limite de {MAX_SCENES} plans pour SigLIP 2."
        ));
    }
    if !model::is_available(root) {
        return Err("Installez SigLIP 2 dans Paramètres → Compréhension des images.".into());
    }
    let scratch = Scratch::new(cache)?;
    let (sizes, images) = extract_frames(
        layout,
        &scratch.0,
        check,
        &progress,
        extraction_batch_size(),
        shared.map_or(FrameReuse::None, FrameReuse::Take),
        |index, scene| {
            if embeddings[index].is_empty() {
                sample_times(scene)
            } else {
                Vec::new()
            }
        },
    )?;
    if images.is_empty() {
        return Err("Aucune image manquante n’a pu être extraite pour SigLIP 2.".into());
    }
    let _ = progress.send(Progress {
        stage: "inference",
        completed: 0,
        total: None,
        device: None,
    });
    let mut vectors = Vec::new();
    let result = model::infer_into(
        root,
        &scratch.0,
        "images",
        &images,
        images.len(),
        check,
        progress,
        &mut vectors,
    );
    let changed = merge_complete_embeddings(&mut embeddings, sizes, vectors);
    if result.is_err()
        && changed
        && let Some(checkpoint) = checkpoint
    {
        checkpoint(&embeddings)?;
    }
    result?;
    Ok((embeddings, false))
}

fn merge_complete_embeddings(
    embeddings: &mut Embeddings,
    sizes: Vec<usize>,
    vectors: Vec<Vec<f32>>,
) -> bool {
    let mut vectors = vectors.into_iter();
    let mut changed = false;
    for (row, size) in embeddings.iter_mut().zip(sizes) {
        if size > vectors.len() {
            break;
        }
        if size > 0 {
            *row = vectors.by_ref().take(size).collect();
            changed = true;
        }
    }
    changed
}

fn similarity(query: &[Vec<f32>], images: &[Vec<f32>]) -> Option<f32> {
    query
        .iter()
        .flat_map(|q| {
            images.iter().map(move |image| {
                q.iter()
                    .zip(image)
                    .map(|(a, b)| a * b)
                    .sum::<f32>()
                    .clamp(-1.0, 1.0)
            })
        })
        .max_by(f32::total_cmp)
}

pub(crate) fn adjacent_similarities(
    library: &Path,
    layout: &SemanticLayout,
) -> Option<Vec<Option<f32>>> {
    // Keep the optional pass bounded on very long sources. Cached embeddings
    // are read one source at a time and never sent to the frontend.
    if layout.scenes.len() > 4000 {
        return None;
    }
    let rows = read_index(library, layout)?;
    let mut previous = None::<&Vec<f32>>;
    Some(
        rows.iter()
            .map(|current| {
                let score = previous.zip(current.first()).and_then(|(left, right)| {
                    similarity(std::slice::from_ref(left), std::slice::from_ref(right))
                });
                previous = current.last();
                score
            })
            .collect(),
    )
}

fn search(
    app: &tauri::AppHandle,
    session_id: &str,
    library: &Path,
    query: &[Vec<f32>],
    sources: Option<&HashSet<String>>,
    filters: Filters,
    exclude: Option<(&Path, i64)>,
    limit: usize,
    content_query: Option<(&str, wd_tagger::Variant)>,
    check: &impl Fn() -> Result<(), String>,
) -> Result<Output, String> {
    let mut results = Vec::new();
    let mut indexed_sources = 0;
    let mut usable_content = false;
    let mut enough_duration = false;
    let source_query = filters.source_query.unwrap_or_default().to_lowercase();
    let sort = |matches: &mut Vec<Match>| {
        matches.sort_unstable_by(|a, b| {
            b.tag_match
                .cmp(&a.tag_match)
                .then_with(|| b.score.total_cmp(&a.score))
                .then_with(|| a.source.cmp(&b.source))
                .then_with(|| a.scene.start_us.cmp(&b.scene.start_us))
        });
    };
    for layout in shot_analysis::semantic_sources(app, session_id.to_owned())? {
        check()?;
        if sources
            .is_some_and(|sources| !sources.contains(layout.source.to_string_lossy().as_ref()))
            || (!source_query.is_empty()
                && !layout
                    .source
                    .to_string_lossy()
                    .to_lowercase()
                    .contains(&source_query))
        {
            continue;
        }
        let embeddings = (!query.is_empty())
            .then(|| read_index(library, &layout))
            .flatten();
        let content =
            content_query.and_then(|(_, variant)| wd_tagger::read(library, &layout, variant));
        if embeddings
            .as_ref()
            .is_none_or(|rows| rows.iter().all(Vec::is_empty))
            && content
                .as_ref()
                .is_none_or(|rows| rows.iter().all(Option::is_none))
        {
            continue;
        }
        let mut content = content.into_iter().flatten();
        indexed_sources += 1;
        for (index, scene) in layout.scenes.into_iter().enumerate() {
            let content = content.next().flatten();
            let vectors = embeddings.as_ref().map(|rows| &rows[index]);
            let artifact = content
                .as_ref()
                .is_some_and(wd_tagger::Content::is_artifact);
            if !artifact && (content.is_some() || vectors.is_some_and(|rows| !rows.is_empty())) {
                usable_content = true;
                enough_duration |= scene.matches(filters.min_seconds, None, None);
            }
            if exclude
                .is_some_and(|(source, start)| source == layout.source && start == scene.start_us)
                || !scene.matches(filters.min_seconds, filters.min_intensity, filters.motion)
                || artifact
            {
                continue;
            }
            let tag_match = content_query.is_some_and(|(words, _)| {
                content
                    .as_ref()
                    .is_some_and(|content| content.supports(words))
            });
            let score = vectors.and_then(|rows| similarity(query, rows));
            if score.is_some() || tag_match {
                results.push(Match {
                    source: layout.source.clone(),
                    scene,
                    score: score.unwrap_or_default(),
                    tag_match,
                    content,
                });
            }
        }
        if results.len() > limit * 2 {
            sort(&mut results);
            results.truncate(limit);
        }
    }
    sort(&mut results);
    results.truncate(limit);
    let reason = if results.is_empty() && indexed_sources > 0 {
        if !usable_content {
            Some("unwantedShot")
        } else if !enough_duration {
            Some("scenesTooShort")
        } else {
            None
        }
    } else {
        None
    };
    Ok(Output::Matches {
        scenes: results,
        indexed_sources,
        reason,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::external_process::media_command;
    use std::time::Instant;

    #[test]
    #[ignore = "requires FFmpeg with libx264 and ffprobe"]
    fn full_range_jpeg_keeps_valid_frames_in_a_partial_batch() {
        let scratch = Scratch::new(&std::env::temp_dir()).unwrap();
        let source = scratch.0.join("limited.mp4");
        let output = media_command("ffmpeg")
            .unwrap()
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=s=320x180:r=24:d=1",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-color_range",
                "tv",
                "-colorspace",
                "bt709",
            ])
            .arg(&source)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let layout = SemanticLayout {
            source,
            signature: "test".into(),
            prefer_nvdec: false,
            scenes: [0, 500_000, 2_000_000]
                .into_iter()
                .map(|start_us| SemanticScene {
                    start_us,
                    end_us: start_us + if start_us == 500_000 { 38_000 } else { 300_000 },
                    intensity: None,
                    motion: None,
                })
                .collect(),
        };
        let progress = Channel::new(|_| Ok(()));
        let mut reference = Vec::new();
        for batch_size in [1, 3] {
            let directory = Scratch::new(&scratch.0).unwrap();
            let (sizes, images) = extract_frames(
                &layout,
                &directory.0,
                &|| Ok(()),
                &progress,
                batch_size,
                FrameReuse::None,
                |index, scene| vec![scene.start_us + if index == 1 { 20_000 } else { 0 }],
            )
            .unwrap();
            assert_eq!(sizes, [1, 1, 0]);
            let mut hashes = Vec::new();
            for name in images {
                let path = directory.0.join(name);
                let output = media_command("ffprobe")
                    .unwrap()
                    .args([
                        "-v",
                        "error",
                        "-show_entries",
                        "stream=color_range",
                        "-of",
                        "csv=p=0",
                    ])
                    .arg(&path)
                    .output()
                    .unwrap();
                assert!(output.status.success());
                assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "pc");
                hashes.push(Sha256::digest(fs::read(path).unwrap()));
            }
            if batch_size == 1 {
                reference = hashes;
            } else {
                assert_eq!(hashes, reference);
            }
        }
    }

    #[test]
    #[ignore = "requires FFmpeg and ffprobe"]
    fn dense_windows_preserve_vfr_frames_and_sample_order() {
        let scratch = Scratch::new(&std::env::temp_dir()).unwrap();
        let source = scratch.0.join("vfr.mkv");
        let output = media_command("ffmpeg")
            .unwrap()
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=s=320x180:r=30:d=12",
                "-vf",
                "select='not(mod(n,2))+not(mod(n,7))'",
                "-fps_mode",
                "passthrough",
                "-c:v",
                "libx264",
                "-g",
                "15",
                "-pix_fmt",
                "yuv420p",
                "-color_range",
                "tv",
                "-colorspace",
                "bt709",
            ])
            .arg(&source)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(window_supported(&source, &|| Ok(())));
        let layout = SemanticLayout {
            source,
            signature: "vfr".into(),
            prefer_nvdec: std::env::var_os("AMV_DERUSH_TEST_NVDEC").is_some(),
            scenes: (0..12)
                .map(|i| SemanticScene {
                    start_us: i * 1_000_000 + 495,
                    end_us: (i + 1) * 1_000_000,
                    intensity: None,
                    motion: None,
                })
                .collect(),
        };
        let read = |scratch: &Path, files: Vec<String>| {
            files
                .into_iter()
                .map(|name| fs::read(scratch.join(name)).unwrap())
                .collect::<Vec<_>>()
        };
        let progress = Channel::new(|_| Ok(()));
        let check = || Ok(());
        let reference = Scratch::new(&scratch.0).unwrap();
        let (sizes, files) = extract_frames(
            &layout,
            &reference.0,
            &check,
            &progress,
            1,
            FrameReuse::None,
            |_, scene| sample_times(scene),
        )
        .unwrap();
        assert_eq!(sizes, vec![1; 12]);
        let reference = read(&reference.0, files);
        let mut shared = SharedFrames::default();
        let wd = Scratch::new(&scratch.0).unwrap();
        let (sizes, files) = extract_frames(
            &layout,
            &wd.0,
            &check,
            &progress,
            3,
            FrameReuse::Save(&mut shared),
            |_, scene| vec![scene.start_us + 125_010, sample_times(scene)[0]],
        )
        .unwrap();
        assert_eq!(sizes, vec![2; 12]);
        for (index, pair) in read(&wd.0, files).chunks_exact(2).enumerate() {
            assert!(
                reference[index] == pair[1],
                "Image WD différente pour le plan {index}"
            );
        }
        assert_eq!(shared.images, 12);
        let semantic = Scratch::new(&scratch.0).unwrap();
        let (sizes, files) = extract_frames(
            &layout,
            &semantic.0,
            &check,
            &progress,
            3,
            FrameReuse::Take(&mut shared),
            |_, scene| sample_times(scene),
        )
        .unwrap();
        assert_eq!(sizes, vec![1; 12]);
        assert!(reference == read(&semantic.0, files));
        assert_eq!(shared.bytes, 0);
    }

    #[test]
    #[ignore = "requires FFmpeg and a local authorized video at least 52 seconds long"]
    fn benchmark_frame_extraction_and_verify_identical_images() {
        let source = PathBuf::from(std::env::var_os("AMV_SEMANTIC_TEST_VIDEO").unwrap());
        let layout = SemanticLayout {
            source,
            signature: String::new(),
            prefer_nvdec: std::env::var_os("AMV_DERUSH_TEST_NVDEC").is_some(),
            scenes: (0..200)
                .map(|index| SemanticScene {
                    start_us: index * 250_000,
                    end_us: (index + 1) * 250_000,
                    intensity: None,
                    motion: None,
                })
                .collect(),
        };
        let progress = Channel::new(|_| Ok(()));
        let directory = std::env::temp_dir();
        let mut reference = None;
        for batch_size in [1, MAX_EXTRACTION_BATCH, MAX_EXTRACTION_BATCH, 1] {
            let scratch = Scratch::new(&directory).unwrap();
            let started = Instant::now();
            let (sizes, images) = extract_frames(
                &layout,
                &scratch.0,
                &|| Ok(()),
                &progress,
                batch_size,
                FrameReuse::None,
                |_, scene| sample_times(scene),
            )
            .unwrap();
            eprintln!(
                "{batch_size} image(s) par processus : {:?} pour {} images",
                started.elapsed(),
                images.len()
            );
            assert_eq!(sizes, vec![1; 200]);
            let hashes: Vec<_> = images
                .iter()
                .map(|name| Sha256::digest(fs::read(scratch.0.join(name)).unwrap()))
                .collect();
            assert_eq!(reference.get_or_insert_with(|| hashes.clone()), &hashes);
        }
    }

    #[test]
    fn cancelled_inference_keeps_complete_shots_and_previous_rows() {
        let mut rows = vec![vec![vec![9.0]], vec![], vec![], vec![vec![7.0]]];
        assert!(merge_complete_embeddings(
            &mut rows,
            vec![0, 1, 3, 0],
            vec![vec![1.0], vec![2.0]]
        ));
        assert_eq!(
            rows,
            vec![vec![vec![9.0]], vec![vec![1.0]], vec![], vec![vec![7.0]]]
        );
    }

    #[test]
    fn multiple_images_keep_a_specific_moment_retrievable() {
        let short = SemanticScene {
            start_us: 1_000_000,
            end_us: 1_100_000,
            intensity: None,
            motion: None,
        };
        assert_eq!(sample_times(&short), [1_000_000]);
        let long = SemanticScene {
            end_us: 6_000_000,
            ..short
        };
        assert_eq!(sample_times(&long), [2_000_000, 3_500_000, 5_000_000]);
        let query = [vec![1., 0.]];
        assert_eq!(similarity(&query, &[vec![0., 1.], vec![1., 0.]]), Some(1.));
        assert_eq!(similarity(&query, &[]), None);
    }

    #[test]
    fn index_reopens_and_rejects_changed_cuts_and_truncation() {
        let scratch = Scratch::new(&std::env::temp_dir()).unwrap();
        let mut layout = SemanticLayout {
            source: PathBuf::from("sample.mp4"),
            signature: "before".into(),
            prefer_nvdec: false,
            scenes: vec![
                SemanticScene {
                    start_us: 0,
                    end_us: 1_000_000,
                    intensity: None,
                    motion: None,
                },
                SemanticScene {
                    start_us: 1_000_000,
                    end_us: 2_000_000,
                    intensity: None,
                    motion: None,
                },
            ],
        };
        let mut vector = vec![0.; DIMENSIONS];
        vector[0] = 1.;
        let vectors = vec![vec![vector.clone()], vec![vector]];
        publish(&scratch.0, &layout, &vectors).unwrap();
        assert!(read_index(&scratch.0, &layout).is_some());
        assert_eq!(count_indexed_scenes(&scratch.0, &layout), Some(2));
        assert_eq!(
            adjacent_similarities(&scratch.0, &layout),
            Some(vec![None, Some(1.0)])
        );
        layout.signature = "changed".into();
        assert!(read_index(&scratch.0, &layout).is_none());
        assert!(adjacent_similarities(&scratch.0, &layout).is_none());
        layout.signature = "before".into();
        fs::OpenOptions::new()
            .write(true)
            .open(cache_path(&scratch.0, &layout))
            .unwrap()
            .set_len(100)
            .unwrap();
        assert!(read_index(&scratch.0, &layout).is_none());
    }

    #[test]
    fn incomplete_legacy_siglip_row_is_not_counted_as_a_finished_plan() {
        let scratch = Scratch::new(&std::env::temp_dir()).unwrap();
        let layout = SemanticLayout {
            source: PathBuf::from("partial.mp4"),
            signature: "partial".into(),
            prefer_nvdec: false,
            scenes: vec![SemanticScene {
                start_us: 0,
                end_us: 6_000_000,
                intensity: None,
                motion: None,
            }],
        };
        let mut vector = vec![0.; DIMENSIONS];
        vector[0] = 1.;
        publish(&scratch.0, &layout, &vec![vec![vector]]).unwrap();
        assert_eq!(count_indexed_scenes(&scratch.0, &layout), Some(0));
        assert!(read_index(&scratch.0, &layout).unwrap()[0].is_empty());
    }

    #[test]
    #[ignore = "requires verified SigLIP 2 CPU pack and an authorized video"]
    fn encodes_real_video_and_text_on_cpu() {
        let root = PathBuf::from(std::env::var_os("AMV_SEMANTIC_TEST_ROOT").unwrap());
        let source = PathBuf::from(std::env::var_os("AMV_SEMANTIC_TEST_VIDEO").unwrap());
        let scenes = fs::read(std::env::var_os("AMV_SEMANTIC_TEST_SCENES").unwrap()).unwrap();
        let layout = SemanticLayout {
            source,
            signature: uuid::Uuid::new_v4().to_string(),
            prefer_nvdec: false,
            scenes: serde_json::from_slice(&scenes).unwrap(),
        };
        let scratch = Scratch::new(&root).unwrap();
        let library = scratch.0.join("library");
        let progress = Channel::new(|_| Ok(()));
        let time = Instant::now();
        let (vectors, cached) = index(
            &root,
            &scratch.0,
            &library,
            &layout,
            &|| Ok(()),
            progress.clone(),
            None,
            None,
        )
        .unwrap();
        assert!(!cached);
        eprintln!(
            "index: {:?}, {} images",
            time.elapsed(),
            vectors.iter().map(Vec::len).sum::<usize>()
        );
        assert!(vectors.iter().all(|images| !images.is_empty()));
        publish(&library, &layout, &vectors).unwrap();
        let time = Instant::now();
        let (_, cached) = index(
            &root,
            &scratch.0,
            &library,
            &layout,
            &|| Ok(()),
            progress.clone(),
            None,
            None,
        )
        .unwrap();
        assert!(cached);
        eprintln!("cache: {:?}", time.elapsed());
        let mut readings = std::collections::BTreeMap::new();
        let descriptions: Vec<String> = std::env::var("AMV_SEMANTIC_TEST_QUERIES")
            .map(|json| serde_json::from_str(&json).unwrap())
            .unwrap_or_else(|_| {
                [
                    "a snowy mountain landscape",
                    "a close-up of a young woman's face",
                    "a city skyline in orange sunset light",
                ]
                .map(str::to_owned)
                .into()
            });
        for description in descriptions {
            let time = Instant::now();
            let query = model::infer(
                &root,
                &scratch.0,
                "text",
                &description,
                1,
                &|| Ok(()),
                progress.clone(),
            )
            .unwrap();
            let mut scores: Vec<_> = layout
                .scenes
                .iter()
                .zip(&vectors)
                .map(|(scene, vectors)| (scene.start_us, similarity(&query, vectors).unwrap()))
                .collect();
            scores.sort_by(|a, b| b.1.total_cmp(&a.1));
            eprintln!("{description}: {:?} {scores:?}", time.elapsed());
            let mut centered: Vec<_> = layout
                .scenes
                .iter()
                .zip(&vectors)
                .filter_map(|(scene, vectors)| {
                    let center = vectors.get(vectors.len() / 2)?;
                    Some((
                        scene.start_us,
                        similarity(&query, std::slice::from_ref(center))?,
                    ))
                })
                .collect();
            centered.sort_by(|a, b| b.1.total_cmp(&a.1));
            eprintln!("centre seul: {centered:?}");
            readings.insert(description, scores);
        }
        if let Some(path) = std::env::var_os("AMV_SEMANTIC_TEST_SCORES") {
            fs::write(path, serde_json::to_vec(&readings).unwrap()).unwrap();
        }
    }
}

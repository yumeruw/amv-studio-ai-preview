use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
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
pub(crate) struct SemanticJobs(Mutex<Option<Job>>);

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
    },
    Index {
        source: String,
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
    let path = source_cache_path(&library, source);
    let metadata = match fs::metadata(&path) {
        Ok(metadata) => metadata,
        Err(_) => return 0,
    };
    let Ok(modified) = metadata.modified() else {
        return 0;
    };
    let Ok(layout) = shot_analysis::semantic_source(app, source) else {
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
    let count = count_indexed_scenes(&library, &layout).unwrap_or(0);
    if let Ok(mut cache) = EMBEDDING_COUNTS.get_or_init(Default::default).lock() {
        if cache.len() >= 4096 {
            cache.clear();
        }
        cache.insert(path, (metadata.len(), modified, layout.signature, count));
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

pub(crate) fn remove_source_index(library: &Path, source: &Path) -> Result<(), String> {
    let path = source_cache_path(library, source);
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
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
                | Operation::ImportTransnet
                | Operation::InstallWd { .. }
                | Operation::UninstallWd { .. }
                | Operation::SelectWd { .. }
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
            Operation::IndexWd { source, variant } => {
                let source = crate::canonical_video_preview_path(Path::new(&source))?;
                if !app.asset_protocol_scope().is_allowed(&source) {
                    return Err("La vidéo n’est pas autorisée pour l’aperçu.".into());
                }
                let layout = shot_analysis::semantic_source(&app, &source)?;
                let (rows, cached) = wd_tagger::analyze(
                    &root,
                    &cache,
                    &library,
                    &layout,
                    variant,
                    &check,
                    &on_progress,
                )?;
                let mutation = app.state::<LibraryMutation>();
                let _guard = mutation.0.lock().map_err(|e| e.to_string())?;
                check()?;
                if shot_analysis::semantic_source(&app, &source)?.signature != layout.signature {
                    return Err("wdSourceChanged".into());
                }
                if !cached {
                    wd_tagger::publish(&library, &layout, variant, &rows)?;
                }
                Ok(Output::Indexed {
                    count: rows.iter().flatten().count(),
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
                    Operation::InstallTransnet => visual::install_cached_weights(&root, &check)?,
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
            Operation::Index { source } => {
                let source = crate::canonical_video_preview_path(Path::new(&source))?;
                if !app.asset_protocol_scope().is_allowed(&source) {
                    return Err("La vidéo n’est pas autorisée pour l’aperçu.".into());
                }
                let layout = shot_analysis::semantic_source(&app, &source)?;
                let (embeddings, cached) =
                    index(&root, &cache, &library, &layout, &check, on_progress)?;
                {
                    check()?;
                    let mutation = app.state::<LibraryMutation>();
                    let _guard = mutation.0.lock().map_err(|e| e.to_string())?;
                    check()?;
                    if shot_analysis::semantic_source(&app, &source)?.signature != layout.signature
                    {
                        return Err("Les coupes ou le média ont changé pendant l’analyse.".into());
                    }
                    if !cached {
                        publish(&library, &layout, &embeddings)?;
                    }
                }
                Ok(Output::Indexed {
                    count: embedded_scene_count(&embeddings),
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

fn cache_path(library: &Path, layout: &SemanticLayout) -> PathBuf {
    source_cache_path(library, &layout.source)
}

fn source_cache_path(library: &Path, source: &Path) -> PathBuf {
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
    start_us: i64,
    time: i64,
    end_us: i64,
    name: String,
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
            .args([
                "-vf",
                JPEG_SCALE,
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
            .arg(scratch.join(&request.name));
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

pub(crate) fn extract_frames(
    layout: &SemanticLayout,
    scratch: &Path,
    check: &impl Fn() -> Result<(), String>,
    progress: &Channel<Progress>,
    batch_size: usize,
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
        pending.extend(times.into_iter().enumerate().map(|(sample, time)| {
            (
                index,
                FrameRequest {
                    start_us: scene.start_us,
                    time,
                    end_us: scene.end_us,
                    name: format!("{index}-{sample}.jpg"),
                },
            )
        }));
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
    let started = std::time::Instant::now();
    for group in pending.chunks(batch_size.max(1)) {
        check()?;
        let requests: Vec<_> = group.iter().map(|(_, request)| request).collect();
        processes += 1;
        let result = extract_batch(&ffmpeg, &layout.source, scratch, &requests, check);
        check()?;
        let retry = result.is_err() && requests.len() > 1;
        if let Err(error) = result {
            first_error.get_or_insert(error);
        }
        for ((index, _), request) in group.iter().zip(&requests) {
            let path = scratch.join(&request.name);
            let mut size = jpeg_size(&path);
            if size.is_none() && retry {
                if path.exists() {
                    fs::remove_file(&path).map_err(|error| error.to_string())?;
                }
                processes += 1;
                retries += 1;
                let result = extract_batch(&ffmpeg, &layout.source, scratch, &[*request], check);
                check()?;
                if let Err(error) = result {
                    first_error.get_or_insert(error);
                }
                size = jpeg_size(&path);
            }
            // A one-frame shot can still be on screen at its midpoint even
            // when the next decoded frame falls outside its time bounds.
            if size.is_none() && expected[*index] == 1 && request.time > request.start_us {
                if path.exists() {
                    fs::remove_file(&path).map_err(|error| error.to_string())?;
                }
                let fallback = FrameRequest {
                    start_us: request.start_us,
                    time: request.start_us,
                    end_us: request.end_us,
                    name: request.name.clone(),
                };
                processes += 1;
                retries += 1;
                let result = extract_batch(&ffmpeg, &layout.source, scratch, &[&fallback], check);
                check()?;
                if let Err(error) = result {
                    first_error.get_or_insert(error);
                }
                size = jpeg_size(&path);
            }
            if let Some(size) = size {
                sample_bytes = sample_bytes.saturating_add(size);
                if sample_bytes > MAX_SAMPLE_BYTES {
                    return Err(
                        "Les images temporaires dépassent la limite de 512 Mio pour cette source."
                            .into(),
                    );
                }
                frames[*index].push(request.name.clone());
            }
        }
        if let Some((index, _)) = group.last() {
            report(*index as u64);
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
        .flat_map(|(frames, size)| frames.into_iter().take(*size))
        .collect();
    crate::analysis_worker::profile(
        &format!(
            "FFmpeg · {} images retenues sur {} · {processes} processus · {retries} reprises",
            images.len(),
            pending.len()
        ),
        started,
    );
    if images.is_empty()
        && let Some(error) = first_error
    {
        return Err(error);
    }
    Ok((sizes, images))
}

pub(crate) fn index(
    root: &Path,
    cache: &Path,
    library: &Path,
    layout: &SemanticLayout,
    check: &(impl Fn() -> Result<(), String> + Sync),
    progress: Channel<Progress>,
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
    let result = model::infer(
        root,
        &scratch.0,
        "images",
        &images,
        images.len(),
        check,
        progress,
    )?;
    let mut vectors = result.into_iter();
    for (row, size) in embeddings.iter_mut().zip(sizes) {
        if size > 0 {
            *row = vectors.by_ref().take(size).collect();
        }
    }
    Ok((embeddings, false))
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
    for layout in shot_analysis::semantic_sources(app)? {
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
    #[ignore = "requires FFmpeg and a local authorized video at least 52 seconds long"]
    fn benchmark_frame_extraction_and_verify_identical_images() {
        let source = PathBuf::from(std::env::var_os("AMV_SEMANTIC_TEST_VIDEO").unwrap());
        let layout = SemanticLayout {
            source,
            signature: String::new(),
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

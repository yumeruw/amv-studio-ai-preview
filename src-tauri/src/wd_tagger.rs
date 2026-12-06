use crate::external_process::python_command;
use std::{
    collections::HashMap,
    fs,
    io::{self, BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::Command,
    sync::{Mutex, OnceLock},
    time::{Duration, SystemTime},
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::ipc::Channel;

use crate::{
    ai_torch_runtime as runtime,
    analysis_worker::{PROTOCOL, TAGGER},
    export_process::run,
    semantic_model::{self, Model, Progress, Scratch},
    semantic_search::{
        FrameReuse, MAX_SCENES, SharedFrames, extract_frames, extraction_batch_size,
    },
    shot_analysis::SemanticLayout,
};

const WORKER: &str = include_str!("../../workers/visual/wd_tagger.py");
const LOCK: &str = include_str!("../../workers/visual/wd-requirements.lock");
const CACHE_REVISION: u32 = 2;
const MAX_ROW: u64 = 8192;
const MAX_LIBRARY: u64 = 512 * 1024 * 1024;
const ERR_MODEL: &str = "wdModelMissing";

#[derive(Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Variant {
    Vit,
    Eva02,
}

impl Variant {
    pub(crate) const ALL: [Self; 2] = [Self::Vit, Self::Eva02];

    fn id(self) -> &'static str {
        match self {
            Self::Vit => "vit",
            Self::Eva02 => "eva02",
        }
    }

    fn model(self) -> &'static Model {
        static MODELS: OnceLock<HashMap<Variant, Model>> = OnceLock::new();
        let models = MODELS.get_or_init(|| {
            serde_json::from_str(include_str!("../../workers/visual/wd-models.json"))
                .expect("checked-in WD manifests")
        });
        &models[&self]
    }

    fn path(self, root: &Path) -> PathBuf {
        root.join(format!("wd-tagger-{}", self.id()))
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Tag {
    name: String,
    category: u8,
    score: f32,
    frames: u8,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Artifact {
    Black,
    Credits,
    TextCard,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Content {
    samples: u8,
    artifact: Option<Artifact>,
    tags: Vec<Tag>,
    fingerprints: Vec<String>,
}

impl Content {
    pub(crate) fn is_artifact(&self) -> bool {
        self.artifact.is_some()
    }

    pub(crate) fn supports(&self, query: &str) -> bool {
        self.tags.iter().any(|tag| {
            if tag.category == 9 || tag.frames * 2 <= self.samples || tag.score < 0.6 {
                return false;
            }
            let name = search_words(&tag.name);
            if query == name {
                return true;
            }
            if tag.category != 4 {
                return false;
            }
            let name = search_words(tag.name.split('(').next().unwrap_or(&tag.name));
            name.len() >= 4 && format!(" {query} ").contains(&format!(" {name} "))
        })
    }

    fn valid(&self) -> bool {
        (1..=3).contains(&self.samples)
            && self.tags.len() <= 44
            && self.fingerprints.len() == usize::from(self.samples)
            && self
                .fingerprints
                .iter()
                .all(|hash| hash.len() == 16 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
            && self.tags.iter().all(|tag| {
                !tag.name.is_empty()
                    && tag.name.len() <= 120
                    && matches!(tag.category, 0 | 4 | 9)
                    && (0.0..=1.0).contains(&tag.score)
                    && (1..=self.samples).contains(&tag.frames)
            })
    }
}

pub(crate) fn search_words(text: &str) -> String {
    text.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

pub(crate) type Rows = Vec<Option<Content>>;

#[derive(Serialize, Deserialize)]
struct Header {
    revision: u32,
    model: String,
    signature: String,
    count: usize,
}

fn runtime_path(root: &Path) -> PathBuf {
    root.join("wd-runtime")
}

fn preference(root: &Path) -> PathBuf {
    root.join("wd-selection.json")
}

pub(crate) fn selected(root: &Path) -> Option<Variant> {
    let bytes = fs::File::open(preference(root)).ok()?.take(32);
    serde_json::from_reader(bytes).ok().flatten()
}

pub(crate) fn select(root: &Path, variant: Option<Variant>) -> Result<(), String> {
    TAGGER.retire();
    atomic_write(root, &preference(root), |file| {
        serde_json::to_writer(file, &variant).map_err(io::Error::other)
    })
}

pub(crate) fn select_if_unset(root: &Path, variant: Variant) -> Result<(), String> {
    if !preference(root).exists() {
        select(root, Some(variant))?;
    }
    Ok(())
}

#[derive(Serialize)]
pub(crate) struct Status {
    supported: bool,
    selected: Option<Variant>,
    models: Vec<ModelStatus>,
}

#[derive(Serialize)]
struct ModelStatus {
    variant: Variant,
    installed: bool,
    model_bytes: u64,
}

fn supported() -> bool {
    cfg!(all(
        target_arch = "x86_64",
        any(windows, target_os = "linux")
    ))
}

pub(crate) fn status(root: &Path) -> Status {
    let python = runtime::python(&runtime_path(root));
    Status {
        supported: supported(),
        selected: selected(root),
        models: Variant::ALL
            .into_iter()
            .map(|variant| {
                let path = variant.path(root);
                let model = variant.model();
                ModelStatus {
                    variant,
                    installed: python.is_file()
                        && model.files.iter().all(|file| {
                            fs::symlink_metadata(path.join(&file.name))
                                .is_ok_and(|meta| meta.is_file() && meta.len() == file.bytes)
                        }),
                    model_bytes: model.files.iter().map(|file| file.bytes).sum(),
                }
            })
            .collect(),
    }
}

#[tauri::command]
pub(crate) fn wd_tagger_status(app: tauri::AppHandle) -> Result<Status, String> {
    Ok(status(&crate::test_paths::dir(&app, "local-data")?))
}

pub(crate) fn install(
    root: &Path,
    variant: Variant,
    check: &impl Fn() -> Result<(), String>,
    report: &Channel<Progress>,
) -> Result<(), String> {
    let _runtime = runtime::reserve()?;
    if !supported() {
        return Err("wdUnsupported".into());
    }
    let destination = variant.path(root);
    let model = variant.model();
    let env = runtime_path(root);
    let python = runtime::python(&env);
    semantic_model::stage(report, "verify");
    if model
        .files
        .iter()
        .try_for_each(|file| semantic_model::verify(&destination, file, check))
        .is_ok()
        && smoke(root, &python, &destination, check).is_ok()
    {
        return Ok(());
    }
    check()?;
    let staged = Scratch::new(root)?;
    semantic_model::download_model(root, model, &staged.0, &destination, check, report)?;
    semantic_model::stage(report, "verify");
    if smoke(root, &python, &staged.0, check).is_err() {
        check()?;
        semantic_model::stage(report, "runtime");
        let stage_env = Scratch::new(root)?;
        let lock = stage_env.0.join("requirements.lock");
        fs::write(&lock, LOCK).map_err(|e| e.to_string())?;
        let installer = Scratch::new(root)?;
        let uv = runtime::command_uv(root, &installer.0, check)?;
        runtime::prepare_environment(&uv, &stage_env.0, &lock, None, check)?;
        semantic_model::stage(report, "verify");
        smoke(root, &runtime::python(&stage_env.0), &staged.0, check)?;
        check()?;
        TAGGER.retire();
        runtime::publish_environment(&stage_env, env)?;
    }
    check()?;
    TAGGER.retire();
    runtime::publish_environment(&staged, destination)?;
    semantic_model::clear_downloads(root, model);
    Ok(())
}

fn worker(
    root: &Path,
    python: &Path,
    model: &Path,
    mode: &str,
) -> Result<(Command, Scratch), String> {
    let work = Scratch::new(root)?;
    fs::write(work.0.join("worker.py"), WORKER).map_err(|e| e.to_string())?;
    fs::write(work.0.join("analysis_protocol.py"), PROTOCOL).map_err(|e| e.to_string())?;
    let mut command = python_command(python);
    command
        .current_dir(&work.0)
        .args(["-I", "-B", "worker.py"])
        .arg(model)
        .arg(mode);
    Ok((command, work))
}

fn smoke(
    root: &Path,
    python: &Path,
    model: &Path,
    check: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    let (mut command, _work) = worker(root, python, model, "--check")?;
    run(
        &mut command,
        "Vérification WD Tagger",
        Some(Duration::from_secs(120)),
        check,
        runtime::discard_stdout,
    )
}

pub(crate) fn uninstall(root: &Path, variant: Variant) -> Result<(), String> {
    let _runtime = runtime::reserve()?;
    TAGGER.retire();
    if selected(root) == Some(variant) {
        select(root, None)?;
    }
    let remove = |path| match fs::remove_dir_all(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    };
    semantic_model::clear_downloads(root, variant.model());
    remove(variant.path(root))?;
    if Variant::ALL.iter().all(|other| !other.path(root).exists()) {
        remove(runtime_path(root))?;
    }
    Ok(())
}

pub(crate) fn index_path(library: &Path, source: &Path, variant: Variant) -> PathBuf {
    let key = Sha256::digest(source.as_os_str().as_encoded_bytes());
    library.join(format!("{key:x}-{}.amvwd", variant.id()))
}

pub(crate) fn has_index(library: &Path, source: &Path, variant: Variant) -> bool {
    index_path(library, source, variant).is_file()
}

#[cfg(test)]
pub(crate) fn remove(library: &Path, source: &Path) -> Result<(), String> {
    for variant in Variant::ALL {
        match fs::remove_file(index_path(library, source, variant)) {
            Ok(()) => (),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(())
}

fn read_row<T: serde::de::DeserializeOwned>(reader: &mut impl BufRead) -> io::Result<T> {
    let mut line = Vec::new();
    reader.take(MAX_ROW).read_until(b'\n', &mut line)?;
    if !line.ends_with(b"\n") {
        return Err(io::Error::other("Ligne WD Tagger incomplète."));
    }
    serde_json::from_slice(&line).map_err(io::Error::other)
}

fn open_index(
    library: &Path,
    layout: &SemanticLayout,
    variant: Variant,
) -> Option<(Header, BufReader<fs::File>)> {
    let mut reader =
        BufReader::new(fs::File::open(index_path(library, &layout.source, variant)).ok()?);
    let header: Header = read_row(&mut reader).ok()?;
    (header.revision == CACHE_REVISION
        && header.model == variant.model().revision
        && header.signature == layout.signature
        && header.count <= layout.scenes.len()
        && layout.scenes.len() <= MAX_SCENES)
        .then_some((header, reader))
}

pub(crate) fn can_checkpoint(library: &Path, layout: &SemanticLayout, variant: Variant) -> bool {
    let existing = fs::File::open(index_path(library, &layout.source, variant))
        .ok()
        .and_then(|file| read_row::<Header>(&mut BufReader::new(file)).ok());
    existing.is_none_or(|header| header.count == 0 || header.signature == layout.signature)
}

pub(crate) fn count(library: &Path, layout: &SemanticLayout, variant: Variant) -> usize {
    struct Count {
        version: (u64, SystemTime),
        signature: String,
        shots: usize,
    }
    static COUNTS: OnceLock<Mutex<HashMap<PathBuf, Count>>> = OnceLock::new();
    let path = index_path(library, &layout.source, variant);
    let Ok(metadata) = fs::symlink_metadata(&path) else {
        return 0;
    };
    let Ok(modified) = metadata.modified() else {
        return 0;
    };
    let version = (metadata.len(), modified);
    let cache = COUNTS.get_or_init(Default::default);
    if let Some(shots) = cache.lock().ok().and_then(|counts| {
        counts
            .get(&path)
            .filter(|entry| entry.version == version && entry.signature == layout.signature)
            .map(|entry| entry.shots)
    }) {
        return shots;
    }
    let shots = read(library, layout, variant).map_or(0, |rows| rows.iter().flatten().count());
    if let Ok(mut counts) = cache.lock() {
        if counts.len() >= 4096 {
            counts.clear();
        }
        counts.insert(
            path,
            Count {
                version,
                signature: layout.signature.clone(),
                shots,
            },
        );
    }
    shots
}

pub(crate) fn read(library: &Path, layout: &SemanticLayout, variant: Variant) -> Option<Rows> {
    let (header, mut reader) = open_index(library, layout, variant)?;
    let mut rows: Rows = (0..layout.scenes.len())
        .map(|_| read_row(&mut reader))
        .collect::<Result<_, _>>()
        .ok()?;
    if rows.iter().flatten().count() != header.count
        || !rows.iter().flatten().all(Content::valid)
        || !reader.fill_buf().ok()?.is_empty()
    {
        return None;
    }
    for (row, scene) in rows.iter_mut().zip(&layout.scenes) {
        if row
            .as_ref()
            .is_some_and(|row| usize::from(row.samples) != sample_times(scene).len())
        {
            *row = None;
        }
    }
    Some(rows)
}

fn cuda_dirs(root: &Path) -> Vec<PathBuf> {
    let env = runtime::cuda_path(root).join("venv");
    if cfg!(windows) {
        let libs = env.join("Lib/site-packages/torch/lib");
        return libs.is_dir().then_some(libs).into_iter().collect();
    }
    fs::read_dir(env.join("lib/python3.10/site-packages/nvidia"))
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .map(|package| package.path().join("lib"))
        .filter(|libs| libs.is_dir())
        .collect()
}

fn sample_times(scene: &crate::shot_analysis::SemanticScene) -> Vec<i64> {
    let duration = scene.end_us - scene.start_us;
    if duration < 300_000 {
        return vec![scene.start_us + duration / 2];
    }
    [2, 5, 8]
        .map(|part| scene.start_us + duration * part / 10)
        .to_vec()
}

pub(crate) fn analyze(
    root: &Path,
    cache: &Path,
    library: &Path,
    layout: &SemanticLayout,
    variant: Variant,
    check: &(impl Fn() -> Result<(), String> + Sync),
    progress: &Channel<Progress>,
    shared: Option<&mut SharedFrames>,
    checkpoint: Option<&dyn Fn(&Rows) -> Result<(), String>>,
) -> Result<(Rows, bool), String> {
    let started = std::time::Instant::now();
    let mut cached =
        read(library, layout, variant).unwrap_or_else(|| vec![None; layout.scenes.len()]);
    crate::analysis_worker::profile("WD Tagger · lecture du cache", started);
    if cached.iter().all(Option::is_some) {
        return Ok((cached, true));
    }
    if layout.scenes.len() > MAX_SCENES {
        return Err("wdTooManyShots".into());
    }
    let model = variant.model();
    let model_dir = variant.path(root);
    let python = runtime::python(&runtime_path(root));
    if !status(root)
        .models
        .iter()
        .any(|entry| entry.variant == variant && entry.installed)
    {
        return Err(ERR_MODEL.into());
    }
    let scratch = Scratch::new(cache)?;
    let (sizes, names) = extract_frames(
        layout,
        &scratch.0,
        check,
        progress,
        extraction_batch_size(),
        shared.map_or(FrameReuse::None, FrameReuse::Save),
        |index, scene| {
            if cached[index].is_none() {
                sample_times(scene)
            } else {
                Vec::new()
            }
        },
    )?;
    if names.is_empty() {
        return Err("wdNoFrames".into());
    }
    let mut names = names.into_iter();
    let groups: Vec<Vec<_>> = sizes
        .into_iter()
        .map(|size| names.by_ref().take(size).collect())
        .collect();
    let _runtime = runtime::reserve()?;
    crate::analysis_worker::SEMANTIC.retire();
    crate::analysis_worker::CUTS.retire();
    let dirs = cuda_dirs(root);
    let mut key = vec![
        model_dir.clone().into_os_string(),
        python.clone().into_os_string(),
    ];
    key.extend(dirs.iter().map(|path| path.as_os_str().to_owned()));
    for file in &model.files {
        let meta = fs::symlink_metadata(model_dir.join(&file.name)).map_err(|e| e.to_string())?;
        key.push(format!("{:?}", meta.modified().map_err(|e| e.to_string())?).into());
    }
    let mut rows = Vec::with_capacity(groups.len());
    let result = TAGGER.request(
        key,
        || {
            for file in &model.files {
                semantic_model::verify(&model_dir, file, check)?;
            }
            let (mut command, work) = worker(cache, &python, &model_dir, "--serve")?;
            if cfg!(unix) && !dirs.is_empty() {
                command.env(
                    "LD_LIBRARY_PATH",
                    std::env::join_paths(&dirs).map_err(|e| e.to_string())?,
                );
            }
            command.args(&dirs);
            Ok((command, work))
        },
        &(&scratch.0, &groups),
        Duration::from_secs(3600),
        check,
        |pipe| {
            let mut reader = BufReader::new(pipe);
            let mut device = [0];
            reader.read_exact(&mut device)?;
            let device = match device[0] {
                0 => "cpu",
                1 => "cuda",
                _ => return Err(io::Error::other("Périphérique WD Tagger invalide.")),
            };
            let total = groups.len() as u64;
            for (index, group) in groups.iter().enumerate() {
                let row: Option<Content> = read_row(&mut reader)?;
                if row.as_ref().map_or(0, |row| usize::from(row.samples)) != group.len()
                    || row.as_ref().is_some_and(|row| !row.valid())
                {
                    return Err(io::Error::other("Résultats WD Tagger invalides."));
                }
                rows.push(row);
                let _ = progress.send(Progress {
                    stage: "inference",
                    completed: index as u64 + 1,
                    total: Some(total),
                    device: Some(device),
                });
            }
            if !reader.fill_buf()?.is_empty() {
                return Err(io::Error::other("Résultats WD Tagger surnuméraires."));
            }
            Ok(())
        },
    );
    let changed = rows.iter().any(Option::is_some);
    for (previous, row) in cached.iter_mut().zip(rows) {
        if row.is_some() {
            *previous = row;
        }
    }
    if result.is_err()
        && changed
        && let Some(checkpoint) = checkpoint
    {
        checkpoint(&cached)?;
    }
    result?;
    Ok((cached, false))
}

pub(crate) fn publish(
    library: &Path,
    layout: &SemanticLayout,
    variant: Variant,
    rows: &Rows,
) -> Result<(), String> {
    let started = std::time::Instant::now();
    let mut bytes = serde_json::to_vec(&Header {
        revision: CACHE_REVISION,
        model: variant.model().revision.clone(),
        signature: layout.signature.clone(),
        count: rows.iter().flatten().count(),
    })
    .map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    for row in rows {
        serde_json::to_writer(&mut bytes, row).map_err(|e| e.to_string())?;
        bytes.push(b'\n');
    }
    let path = index_path(library, &layout.source, variant);
    fs::create_dir_all(library).map_err(|e| e.to_string())?;
    let mut total = bytes.len() as u64;
    for file in fs::read_dir(library)
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
    {
        let other = file.path();
        if other != path && other.extension().is_some_and(|ext| ext == "amvwd") {
            total = total.saturating_add(file.metadata().map_or(0, |meta| meta.len()));
        }
    }
    if total > MAX_LIBRARY {
        return Err("wdCacheFull".into());
    }
    let result = atomic_write(library, &path, |file| file.write_all(&bytes));
    crate::analysis_worker::profile("WD Tagger · écriture du cache", started);
    result
}

fn atomic_write(
    dir: &Path,
    path: &Path,
    write: impl FnOnce(&mut fs::File) -> io::Result<()>,
) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let temp = dir.join(format!(".wd-{}.tmp", uuid::Uuid::new_v4()));
    let mut file = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temp)
        .map_err(|e| e.to_string())?;
    let result = write(&mut file).and_then(|_| file.sync_all());
    drop(file);
    let result = result.and_then(|_| crate::publish_thumbnail_temp_file(&temp, path));
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shot_analysis::SemanticScene;

    #[test]
    fn caches_variants_independently_and_rejects_changed_cuts() {
        let directory = Scratch::new(&std::env::temp_dir()).unwrap();
        let mut layout = SemanticLayout {
            source: directory.0.join("episode.mp4"),
            signature: "indexed-cuts".into(),
            prefer_nvdec: false,
            scenes: vec![SemanticScene {
                start_us: 0,
                end_us: 900_000,
                intensity: None,
                motion: None,
            }],
        };
        let vit = vec![Some(Content {
            samples: 3,
            artifact: None,
            fingerprints: vec!["0000000000000001".into(); 3],
            tags: vec![Tag {
                name: "guts_(berserk)".into(),
                category: 4,
                score: 0.95,
                frames: 2,
            }],
        })];
        let eva = vec![None];
        publish(&directory.0, &layout, Variant::Vit, &vit).unwrap();
        publish(&directory.0, &layout, Variant::Eva02, &eva).unwrap();
        assert_eq!(count(&directory.0, &layout, Variant::Vit), 1);
        assert_eq!(count(&directory.0, &layout, Variant::Eva02), 0);
        let rows = read(&directory.0, &layout, Variant::Vit).unwrap();
        assert!(rows[0].as_ref().unwrap().supports("guts walking"));
        assert!(!rows[0].as_ref().unwrap().supports("another character"));
        let partial = vec![Some(Content {
            samples: 1,
            artifact: None,
            fingerprints: vec!["0000000000000001".into()],
            tags: vec![],
        })];
        publish(&directory.0, &layout, Variant::Eva02, &partial).unwrap();
        assert_eq!(count(&directory.0, &layout, Variant::Eva02), 0);
        assert!(read(&directory.0, &layout, Variant::Eva02).unwrap()[0].is_none());
        layout.signature = "changed-cuts".into();
        assert!(read(&directory.0, &layout, Variant::Vit).is_none());
        remove(&directory.0, &layout.source).unwrap();
        assert!(!has_index(&directory.0, &layout.source, Variant::Vit));
        assert!(!has_index(&directory.0, &layout.source, Variant::Eva02));
    }

    #[test]
    #[ignore = "requires an isolated root with WD ViT installed and a local test video"]
    fn indexes_three_images_per_scene_through_the_worker_and_reuses_the_cache() {
        let root = PathBuf::from(std::env::var_os("AMV_WD_TEST_ROOT").unwrap());
        let source = PathBuf::from(std::env::var_os("AMV_WD_TEST_VIDEO").unwrap());
        let test = Scratch::new(&root).unwrap();
        let layout = SemanticLayout {
            source,
            signature: "wd-integration-test".into(),
            prefer_nvdec: false,
            scenes: (0..3)
                .map(|index| SemanticScene {
                    start_us: index * 1_000_000,
                    end_us: (index + 1) * 1_000_000,
                    intensity: None,
                    motion: None,
                })
                .collect(),
        };
        let library = test.0.join("index");
        let report = Channel::new(|_| Ok(()));
        let (rows, cached) = analyze(
            &root,
            &test.0,
            &library,
            &layout,
            Variant::Vit,
            &|| Ok(()),
            &report,
            None,
            None,
        )
        .unwrap();
        assert!(!cached);
        assert_eq!(
            rows.iter()
                .flatten()
                .map(|row| row.samples)
                .collect::<Vec<_>>(),
            [3; 3]
        );
        publish(&library, &layout, Variant::Vit, &rows).unwrap();
        TAGGER.retire();
        let (_, cached) = analyze(
            &root,
            &test.0,
            &library,
            &layout,
            Variant::Vit,
            &|| Ok(()),
            &report,
            None,
            None,
        )
        .unwrap();
        assert!(cached);
    }
}

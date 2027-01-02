use crate::{external_process::python_command, pack_download};
use std::{
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    process::Command,
    sync::{LazyLock, Mutex},
    time::{Duration, SystemTime},
};

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;

use crate::ai_torch_runtime::{self as runtime, Backend, DEVICE_WORKER, python};
use crate::export_process::run;

pub(crate) const DIMENSIONS: usize = 768;
pub(crate) const INDEX_REVISION: u32 = 1;
const LOCK: &str = include_str!("../../workers/semantic/requirements.lock");
const CUDA_LOCK: &str = include_str!("../../workers/semantic/requirements-cu128.lock");
const WORKER: &str = include_str!("../../workers/semantic/worker.py");
type Stamps = Vec<(u64, SystemTime)>;
static VERIFIED_MODEL: Mutex<Option<(PathBuf, Stamps)>> = Mutex::new(None);

#[derive(Deserialize)]
pub(crate) struct Model {
    pub(crate) repository: String,
    pub(crate) revision: String,
    pub(crate) files: Vec<ModelFile>,
}

#[derive(Deserialize)]
pub(crate) struct ModelFile {
    pub(crate) name: String,
    pub(crate) bytes: u64,
    sha256: String,
}

pub(crate) fn model() -> &'static Model {
    static MODEL: LazyLock<Model> = LazyLock::new(|| {
        serde_json::from_str(include_str!("../../workers/semantic/model.json"))
            .expect("checked-in SigLIP 2 manifest")
    });
    &MODEL
}

#[derive(Clone, Serialize)]
pub(crate) struct Progress {
    pub(crate) stage: &'static str,
    pub(crate) completed: u64,
    pub(crate) total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) device: Option<&'static str>,
}

#[derive(Serialize)]
pub(crate) struct ModelStatus {
    supported: bool,
    installed: bool,
    cuda_installed: bool,
    update_available: bool,
    cuda_update_available: bool,
    model_bytes: u64,
    revision: String,
}

pub(crate) struct Scratch(pub(crate) PathBuf);

impl Scratch {
    pub(crate) fn new(parent: &Path) -> Result<Self, String> {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        let path = parent.join(format!(".amv-semantic-{}", uuid::Uuid::new_v4()));
        let builder = {
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                let mut builder = fs::DirBuilder::new();
                builder.mode(0o700);
                builder
            }
            #[cfg(not(unix))]
            fs::DirBuilder::new()
        };
        builder.create(&path).map_err(|e| e.to_string())?;
        Ok(Self(path))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        if let Err(error) = fs::remove_dir_all(&self.0) {
            if error.kind() == io::ErrorKind::NotFound {
                return;
            }
            // A Windows process may keep its working directory open briefly
            // after releasing all input files. Never wait on the caller's path,
            // or recursively delete anything newly written during a retry.
            #[cfg(windows)]
            if matches!(error.raw_os_error(), Some(5 | 32 | 145)) {
                let path = self.0.clone();
                if std::thread::Builder::new()
                    .name("amv-scratch".into())
                    .spawn(move || {
                        for delay in [80, 320, 1000] {
                            std::thread::sleep(Duration::from_millis(delay));
                            match fs::remove_dir(&path) {
                                Ok(()) => return,
                                Err(e) if e.kind() == io::ErrorKind::NotFound => return,
                                Err(e) if delay == 1000 => {
                                    eprintln!("Failed to release analysis workspace: {e}")
                                }
                                Err(_) => {}
                            }
                        }
                    })
                    .is_ok()
                {
                    return;
                }
            }
            eprintln!("Failed to release analysis workspace: {error}");
        }
    }
}

pub(crate) fn path(root: &Path) -> PathBuf {
    root.join("semantic-siglip2")
}

pub(crate) fn cpu_python(root: &Path) -> PathBuf {
    python(&path(root))
}

fn supported() -> bool {
    cfg!(all(
        target_arch = "x86_64",
        any(windows, target_os = "linux")
    ))
}

fn installed(root: &Path, model: &Model) -> bool {
    python(root).is_file()
        && model.files.iter().all(|file| {
            fs::symlink_metadata(root.join("model").join(&file.name))
                .is_ok_and(|metadata| metadata.is_file() && metadata.len() == file.bytes)
        })
}

pub(crate) fn status(root: &Path) -> ModelStatus {
    let model = model();
    let cuda_installed = cuda_installed(root);
    let cuda_update_available =
        cuda_installed && !runtime::matches_lock(&runtime::cuda_path(root), CUDA_LOCK);
    let root = path(root);
    let installed = installed(&root, model);
    ModelStatus {
        supported: supported(),
        installed,
        cuda_installed,
        update_available: installed && !runtime::matches_lock(&root, LOCK),
        cuda_update_available,
        model_bytes: model.files.iter().map(|file| file.bytes).sum(),
        revision: model.revision.clone(),
    }
}

pub(crate) fn is_available(root: &Path) -> bool {
    installed(&path(root), model())
}

fn verify_file(
    root: &Path,
    file: &ModelFile,
    check: &impl Fn() -> Result<(), String>,
    progress: impl Fn(u64),
) -> Result<(), String> {
    pack_download::verify_with_progress(
        &root.join(&file.name),
        file.bytes,
        &file.sha256,
        check,
        progress,
    )
}

pub(crate) fn verify_files(
    root: &Path,
    model: &Model,
    check: &impl Fn() -> Result<(), String>,
    report: Option<&Channel<Progress>>,
) -> Result<(), String> {
    let total = model.files.iter().map(|file| file.bytes).sum();
    let mut completed = 0;
    for file in &model.files {
        verify_file(root, file, check, |bytes| {
            if let Some(report) = report
                && (completed == 0 || bytes != 0)
            {
                let _ = report.send(Progress {
                    stage: "verify",
                    completed: completed + bytes,
                    total: Some(total),
                    device: None,
                });
            }
        })?;
        completed += file.bytes;
    }
    Ok(())
}

fn verify_model(
    root: &Path,
    check: &impl Fn() -> Result<(), String>,
    report: Option<&Channel<Progress>>,
) -> Result<Stamps, String> {
    let model = model();
    let stamps = || -> Result<Stamps, String> {
        model
            .files
            .iter()
            .map(|file| {
                let meta =
                    fs::symlink_metadata(root.join(&file.name)).map_err(|e| e.to_string())?;
                if !meta.is_file() || meta.len() != file.bytes {
                    return Err(format!("Taille de {} incorrecte.", file.name));
                }
                Ok((meta.len(), meta.modified().map_err(|e| e.to_string())?))
            })
            .collect()
    };
    let before = stamps()?;
    let mut verified = VERIFIED_MODEL.lock().map_err(|e| e.to_string())?;
    if verified
        .as_ref()
        .is_some_and(|(path, saved)| path == root && *saved == before)
    {
        return Ok(before);
    }
    verify_files(root, model, check, report)?;
    if stamps()? != before {
        return Err("Le modèle a changé pendant sa vérification.".into());
    }
    *verified = Some((root.to_path_buf(), before.clone()));
    Ok(before)
}

pub(crate) fn install(
    root: &Path,
    check: &impl Fn() -> Result<(), String>,
    report: &Channel<Progress>,
) -> Result<(), String> {
    let _runtime = runtime::reserve()?;
    if !supported() {
        return Err("Cette plateforme ne dispose pas du pack SigLIP 2.".into());
    }
    let destination = path(root);
    let existing_model = destination.join("model");
    stage(report, "verify");
    // Explicit repair must rehash even if the cached file dates match.
    *VERIFIED_MODEL.lock().map_err(|e| e.to_string())? = None;
    let current_runtime = runtime::matches_lock(&destination, LOCK);
    let valid_weights = verify_model(&existing_model, check, Some(report)).is_ok();
    check()?;
    let test_cpu = |model_dir: &Path| {
        stage(report, "test_model");
        smoke_model(root, &destination, Backend::Cpu, model_dir, check).is_ok()
    };
    if current_runtime && valid_weights && test_cpu(&existing_model) {
        return Ok(());
    }
    check()?;
    let staged = Scratch::new(root)?;
    let model = model();
    let model_dir = staged.0.join("model");
    fs::create_dir(&model_dir).map_err(|e| e.to_string())?;
    if valid_weights {
        // The entire pack has just passed verify_model. Reuse it without
        // hashing another 1.5 GB or downloading it again for a runtime update.
        for file in &model.files {
            check()?;
            pack_download::stage(
                &existing_model.join(&file.name),
                &model_dir.join(&file.name),
            )?;
        }
    } else {
        download_model(root, model, &model_dir, &existing_model, check, report)?;
    }
    if current_runtime && !valid_weights && test_cpu(&model_dir) {
        check()?;
        crate::analysis_worker::SEMANTIC.retire();
        let replacement = Scratch(model_dir);
        runtime::publish_environment(&replacement, existing_model)?;
        clear_downloads(root, model);
        return Ok(());
    }
    check()?;
    let lock = staged.0.join("requirements.lock");
    fs::write(&lock, LOCK).map_err(|e| e.to_string())?;
    runtime::prepare(root, &staged.0, &lock, Backend::Cpu, check, &|step| {
        stage(report, step)
    })?;
    stage(report, "test_model");
    smoke_model(root, &staged.0, Backend::Cpu, &model_dir, check)?;
    check()?;
    crate::analysis_worker::SEMANTIC.retire();
    crate::analysis_worker::CUTS.retire();
    runtime::publish_environment(&staged, destination)?;
    clear_downloads(root, model);
    Ok(())
}

pub(crate) fn stage(report: &Channel<Progress>, stage: &'static str) {
    let _ = report.send(Progress {
        stage,
        completed: 0,
        total: None,
        device: None,
    });
}

pub(crate) fn download_model(
    root: &Path,
    model: &Model,
    model_dir: &Path,
    existing: &Path,
    check: &impl Fn() -> Result<(), String>,
    report: &Channel<Progress>,
) -> Result<(), String> {
    let total = model.files.iter().map(|file| file.bytes).sum();
    let mut downloaded = 0;
    for file in &model.files {
        let target = model_dir.join(&file.name);
        let update = |stage, bytes| {
            let _ = report.send(Progress {
                stage,
                completed: downloaded + bytes,
                total: Some(total),
                device: None,
            });
        };
        if verify_file(existing, file, check, |read| update("verify", read)).is_ok() {
            pack_download::stage(&existing.join(&file.name), &target)?;
        } else {
            check()?;
            let url = format!(
                "https://huggingface.co/{}/resolve/{}/{}",
                model.repository, model.revision, file.name
            );
            pack_download::fetch(
                &root.join("pack-downloads"),
                "curl",
                &target,
                pack_download::Package {
                    url: &url,
                    bytes: file.bytes,
                    sha256: &file.sha256,
                    timeout: Duration::from_secs(1800),
                },
                check,
                update,
            )?;
        }
        downloaded += file.bytes;
    }
    Ok(())
}

pub(crate) fn clear_downloads(root: &Path, model: &Model) {
    for file in &model.files {
        pack_download::forget(&root.join("pack-downloads"), &file.sha256);
    }
}

pub(crate) fn uninstall(root: &Path) -> Result<(), String> {
    let _runtime = runtime::reserve()?;
    crate::analysis_worker::SEMANTIC.retire();
    crate::analysis_worker::CUTS.retire();
    *VERIFIED_MODEL.lock().map_err(|e| e.to_string())? = None;
    clear_downloads(root, model());
    match fs::remove_dir_all(path(root)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

fn cuda_installed(root: &Path) -> bool {
    python(&runtime::cuda_path(root)).is_file()
}

pub(crate) fn install_cuda(
    root: &Path,
    check: &impl Fn() -> Result<(), String>,
    report: Channel<Progress>,
) -> Result<(), String> {
    let _runtime = runtime::reserve()?;
    if !supported() || !is_available(root) {
        return Err("Installez d’abord le pack SigLIP 2 sur Windows ou Linux x86-64.".into());
    }
    let destination = runtime::cuda_path(root);
    let model_dir = path(root).join("model");
    stage(&report, "verify");
    verify_model(&model_dir, check, Some(&report))?;
    if runtime::matches_lock(&destination, CUDA_LOCK) && python(&destination).is_file() {
        stage(&report, "test_model");
        if smoke_model(root, &destination, Backend::Cuda, &model_dir, check).is_ok() {
            return Ok(());
        }
    }
    check()?;
    let staged = Scratch::new(root)?;
    let lock = staged.0.join("requirements.lock");
    fs::write(&lock, CUDA_LOCK).map_err(|e| e.to_string())?;
    runtime::prepare(root, &staged.0, &lock, Backend::Cuda, check, &|step| {
        stage(&report, step)
    })?;
    stage(&report, "test_model");
    smoke_model(root, &staged.0, Backend::Cuda, &model_dir, check)?;
    check()?;
    crate::analysis_worker::SEMANTIC.retire();
    crate::analysis_worker::TAGGER.retire();
    crate::analysis_worker::CUTS.retire();
    runtime::publish_environment(&staged, destination)
}

fn smoke_model(
    root: &Path,
    runtime_root: &Path,
    backend: Backend,
    model_dir: &Path,
    check: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    if !python(runtime_root).is_file() {
        return Err("runtimeMissing".into());
    }
    let validation = Scratch::new(root)?;
    let mut command = inference_command(
        runtime_root,
        backend,
        model_dir,
        &validation.0,
        "text",
        &"test",
    )?;
    run(
        &mut command,
        "Validation de SigLIP 2",
        Some(Duration::from_secs(120)),
        check,
        |mut pipe| {
            let mut buffer = [0_u8; DIMENSIONS * 4];
            pipe.read_exact(&mut buffer)?;
            decode_vector(&buffer)?;
            if pipe.read(&mut [0])? != 0 {
                return Err(io::Error::other("Sortie d’inférence trop longue."));
            }
            Ok(())
        },
    )
}

pub(crate) fn uninstall_cuda(root: &Path) -> Result<(), String> {
    let _runtime = runtime::reserve()?;
    crate::analysis_worker::SEMANTIC.retire();
    crate::analysis_worker::TAGGER.retire();
    crate::analysis_worker::CUTS.retire();
    match fs::remove_dir_all(runtime::cuda_path(root)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

fn inference_command(
    runtime_root: &Path,
    backend: Backend,
    model_dir: &Path,
    scratch: &Path,
    operation: &str,
    request: &impl Serialize,
) -> Result<Command, String> {
    fs::write(scratch.join("worker.py"), WORKER).map_err(|e| e.to_string())?;
    fs::write(scratch.join("torch_device.py"), DEVICE_WORKER).map_err(|e| e.to_string())?;
    let json = serde_json::to_vec(request).map_err(|e| e.to_string())?;
    fs::write(scratch.join("request.json"), json).map_err(|e| e.to_string())?;
    let mut command = python_command(python(runtime_root));
    command
        .current_dir(scratch)
        .env("OPENBLAS_NUM_THREADS", "1")
        .args(["-I", "-B", "worker.py"])
        .arg(model_dir)
        .args([operation, backend.name()]);
    Ok(command)
}

pub(crate) fn infer_text(
    root: &Path,
    scratch: &Path,
    text: &str,
    check: &impl Fn() -> Result<(), String>,
    report: Channel<Progress>,
) -> Result<Vec<Vec<f32>>, String> {
    let mut vectors = Vec::new();
    infer_into(
        root,
        scratch,
        Inference::Text(text),
        check,
        report,
        &mut vectors,
    )?;
    Ok(vectors)
}

struct ModelWorker {
    device: &'static str,
    key: Vec<std::ffi::OsString>,
    command: Command,
}

fn worker_spec(
    root: &Path,
    check: &impl Fn() -> Result<(), String>,
) -> Result<ModelWorker, String> {
    if !is_available(root) {
        return Err("Installez SigLIP 2 dans Paramètres → Compréhension des images.".into());
    }
    let model_root = path(root);
    let model_dir = model_root.join("model");
    let stamps = verify_model(&model_dir, check, None)?;
    let (runtime_root, backend) = if cuda_installed(root) {
        (runtime::cuda_path(root), Backend::Cuda)
    } else {
        (model_root, Backend::Cpu)
    };
    let python = python(&runtime_root);
    let key = vec![
        model_dir.as_os_str().to_owned(),
        python.as_os_str().to_owned(),
        format!("{stamps:?}").into(),
    ];
    let mut command = python_command(&python);
    command
        .env("OPENBLAS_NUM_THREADS", "1")
        .args(["-I", "-B", "worker.py"])
        .arg(&model_dir)
        .args(["--serve", backend.name()]);
    Ok(ModelWorker {
        key,
        command,
        device: backend.name(),
    })
}

fn start_worker(cache: &Path, mut command: Command) -> Result<(Command, Scratch), String> {
    let worker = Scratch::new(cache)?;
    for (name, contents) in [
        ("worker.py", WORKER),
        ("torch_device.py", DEVICE_WORKER),
        ("analysis_protocol.py", crate::analysis_worker::PROTOCOL),
    ] {
        fs::write(worker.0.join(name), contents).map_err(|e| e.to_string())?;
    }
    command.current_dir(&worker.0);
    Ok((command, worker))
}

pub(crate) fn prepare_imports(
    root: &Path,
    cache: &Path,
    check: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    let ModelWorker { key, command, .. } = worker_spec(root, check)?;
    check()?;
    crate::analysis_worker::SEMANTIC.preload(key, || start_worker(cache, command))
}

#[derive(Serialize)]
#[serde(untagged)]
pub(crate) enum Inference<'a> {
    Text(&'a str),
    Images(&'a [String]),
}

pub(crate) fn infer_into(
    root: &Path,
    scratch: &Path,
    request: Inference<'_>,
    check: &impl Fn() -> Result<(), String>,
    report: Channel<Progress>,
    vectors: &mut Vec<Vec<f32>>,
) -> Result<(), String> {
    // The wire format has no separate length field. Waiting for more vectors
    // than the worker was asked to emit would stall the request.
    let (operation, count) = match &request {
        Inference::Text(_) => ("text", 1),
        Inference::Images(images) => ("images", images.len()),
    };
    let _runtime = runtime::reserve()?;
    crate::analysis_worker::TAGGER.retire();
    let ModelWorker {
        key,
        command,
        device,
    } = worker_spec(root, check)?;
    if device == Backend::Cuda.name() {
        crate::analysis_worker::CUTS.retire();
    }
    crate::analysis_worker::SEMANTIC.request(
        key,
        || start_worker(scratch.parent().unwrap_or(scratch), command),
        &(operation, scratch, request),
        Duration::from_secs(3600),
        check,
        |pipe| {
            vectors.reserve(count);
            let mut buffer = [0_u8; DIMENSIONS * 4];
            for offset in 0..count {
                pipe.read_exact(&mut buffer)?;
                vectors.push(decode_vector(&buffer)?);
                if offset % 4 == 3 || offset + 1 == count {
                    let _ = report.send(Progress {
                        stage: "inference",
                        completed: offset as u64 + 1,
                        total: Some(count as u64),
                        device: Some(device),
                    });
                }
            }
            Ok(())
        },
    )
}

pub(crate) fn decode_vector(buffer: &[u8; DIMENSIONS * 4]) -> io::Result<Vec<f32>> {
    let (values, _) = buffer.as_chunks::<4>();
    let vector: Vec<_> = values.iter().copied().map(f32::from_le_bytes).collect();
    let norm: f32 = vector.iter().map(|value| value * value).sum();
    if !(0.98..=1.02).contains(&norm) {
        return Err(io::Error::other("Vecteur SigLIP 2 invalide."));
    }
    Ok(vector)
}

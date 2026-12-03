use crate::external_process::{background_command, python_command};
use std::{
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
    time::{Duration, Instant, SystemTime},
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::ipc::Channel;

use crate::ai_torch_runtime::{self as runtime, Backend, DEVICE_WORKER, discard_stdout, python};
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

pub(crate) fn model() -> Model {
    serde_json::from_str(include_str!("../../workers/semantic/model.json"))
        .expect("checked-in SigLIP 2 manifest")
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
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn path(root: &Path) -> PathBuf {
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

pub(crate) fn status(root: &Path) -> ModelStatus {
    let model = model();
    let cuda_installed = cuda_installed(root);
    let root = path(root);
    let installed = python(&root).is_file()
        && model.files.iter().all(|file| {
            fs::symlink_metadata(root.join("model").join(&file.name))
                .is_ok_and(|metadata| metadata.is_file() && metadata.len() == file.bytes)
        });
    ModelStatus {
        supported: supported(),
        installed,
        cuda_installed,
        model_bytes: model.files.iter().map(|file| file.bytes).sum(),
        revision: model.revision,
    }
}

pub(crate) fn is_available(root: &Path) -> bool {
    status(root).installed
}

pub(crate) fn verify(
    root: &Path,
    file: &ModelFile,
    check: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    let path = root.join(&file.name);
    let metadata = fs::symlink_metadata(&path).map_err(|_| "Fichier du modèle absent.")?;
    if !metadata.is_file() || metadata.len() != file.bytes {
        return Err(format!("Taille de {} incorrecte.", file.name));
    }
    let mut reader = fs::File::open(path).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 1024 * 1024];
    loop {
        check()?;
        let bytes = reader.read(&mut buffer).map_err(|e| e.to_string())?;
        if bytes == 0 {
            break;
        }
        hash.update(&buffer[..bytes]);
    }
    if format!("{:x}", hash.finalize()) != file.sha256 {
        return Err(format!("Empreinte de {} incorrecte.", file.name));
    }
    Ok(())
}

fn verify_model(root: &Path, check: &impl Fn() -> Result<(), String>) -> Result<Stamps, String> {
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
    for file in &model.files {
        verify(root, file, check)?;
    }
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
    if destination.exists() {
        return Err("Un pack SigLIP 2 existe déjà. Désinstalle-le avant de le remplacer.".into());
    }
    let staged = Scratch::new(root)?;
    let model = model();
    let model_dir = staged.0.join("model");
    fs::create_dir(&model_dir).map_err(|e| e.to_string())?;
    download_model(&model, &model_dir, check, report)?;
    let _ = report.send(Progress {
        stage: "runtime",
        completed: 0,
        total: None,
        device: None,
    });
    let lock = staged.0.join("requirements.lock");
    fs::write(&lock, LOCK).map_err(|e| e.to_string())?;
    runtime::prepare(root, &staged.0, &lock, Backend::Cpu, check)?;
    let mut smoke = python_command(python(&staged.0));
    smoke.args(["-I", "-B", "-c", "import torch; from transformers import Siglip2Model, Siglip2ImageProcessor; assert torch.__version__ == '2.8.0+cpu'"]);
    run(
        &mut smoke,
        "Vérification du runtime SigLIP 2",
        Some(Duration::from_secs(120)),
        check,
        discard_stdout,
    )?;
    check()?;
    fs::rename(&staged.0, destination).map_err(|e| format!("Publication du pack impossible : {e}"))
}

pub(crate) fn download_model(
    model: &Model,
    model_dir: &Path,
    check: &impl Fn() -> Result<(), String>,
    report: &Channel<Progress>,
) -> Result<(), String> {
    let total = model.files.iter().map(|file| file.bytes).sum();
    let mut downloaded = 0;
    for file in &model.files {
        let url = format!(
            "https://huggingface.co/{}/resolve/{}/{}",
            model.repository, model.revision, file.name
        );
        let target = model_dir.join(&file.name);
        let mut command = background_command("curl");
        command
            .args([
                "-q",
                "--fail",
                "--silent",
                "--show-error",
                "--location",
                "--proto",
                "=https",
                "--proto-redir",
                "=https",
                "--max-filesize",
            ])
            .arg(file.bytes.to_string())
            .arg("--output")
            .arg(&target)
            .arg(url);
        let mut updated = Instant::now();
        run(
            &mut command,
            "Téléchargement du modèle",
            Some(Duration::from_secs(1800)),
            || {
                check()?;
                if updated.elapsed() >= Duration::from_millis(250) {
                    updated = Instant::now();
                    let progress =
                        fs::metadata(&target).map_or(0, |metadata| metadata.len().min(file.bytes));
                    let _ = report.send(Progress {
                        stage: "download",
                        completed: downloaded + progress,
                        total: Some(total),
                        device: None,
                    });
                }
                Ok(())
            },
            discard_stdout,
        )?;
        verify(model_dir, file, check)?;
        downloaded += file.bytes;
    }
    Ok(())
}

pub(crate) fn uninstall(root: &Path) -> Result<(), String> {
    let _runtime = runtime::reserve()?;
    crate::analysis_worker::SEMANTIC.retire();
    crate::analysis_worker::CUTS.retire();
    *VERIFIED_MODEL.lock().map_err(|e| e.to_string())? = None;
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
    if destination.exists() {
        return Err("Un runtime CUDA existe déjà. Retire-le avant de le remplacer.".into());
    }
    let model_dir = path(root).join("model");
    verify_model(&model_dir, check)?;
    let staged = Scratch::new(root)?;
    let lock = staged.0.join("requirements.lock");
    fs::write(&lock, CUDA_LOCK).map_err(|e| e.to_string())?;
    let _ = report.send(Progress {
        stage: "runtime",
        completed: 0,
        total: None,
        device: None,
    });
    runtime::prepare(root, &staged.0, &lock, Backend::Cuda, check)?;
    let validation = Scratch::new(root)?;
    let mut command = inference_command(
        &staged.0,
        Backend::Cuda,
        &model_dir,
        &validation.0,
        "text",
        &"test",
    )?;
    run(
        &mut command,
        "Validation de SigLIP 2 sur CUDA",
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
    )?;
    check()?;
    fs::rename(&staged.0, destination)
        .map_err(|e| format!("Publication du runtime CUDA impossible : {e}"))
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

pub(crate) fn infer(
    root: &Path,
    scratch: &Path,
    operation: &str,
    request: &impl Serialize,
    count: usize,
    check: &impl Fn() -> Result<(), String>,
    report: Channel<Progress>,
) -> Result<Vec<Vec<f32>>, String> {
    let _runtime = runtime::reserve()?;
    crate::analysis_worker::TAGGER.retire();
    if !status(root).installed {
        return Err("Installez SigLIP 2 dans Paramètres → Compréhension des images.".into());
    }
    let model_root = path(root);
    let model_dir = model_root.join("model");
    let stamps = verify_model(&model_dir, check)?;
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
    crate::analysis_worker::SEMANTIC.request(
        key,
        || {
            let worker = Scratch::new(root)?;
            for (name, contents) in [
                ("worker.py", WORKER),
                ("torch_device.py", DEVICE_WORKER),
                ("analysis_protocol.py", crate::analysis_worker::PROTOCOL),
            ] {
                fs::write(worker.0.join(name), contents).map_err(|e| e.to_string())?;
            }
            let mut command = python_command(&python);
            command
                .current_dir(&worker.0)
                .env("OPENBLAS_NUM_THREADS", "1")
                .args(["-I", "-B", "worker.py"])
                .arg(&model_dir)
                .args(["--serve", backend.name()]);
            Ok((command, worker))
        },
        &(operation, scratch, request),
        Duration::from_secs(3600),
        check,
        |pipe| {
            let mut vectors = Vec::with_capacity(count);
            let mut buffer = [0_u8; DIMENSIONS * 4];
            for offset in 0..count {
                pipe.read_exact(&mut buffer)?;
                vectors.push(decode_vector(&buffer)?);
                if offset % 4 == 3 || offset + 1 == count {
                    let _ = report.send(Progress {
                        stage: "inference",
                        completed: offset as u64 + 1,
                        total: Some(count as u64),
                        device: Some(backend.name()),
                    });
                }
            }
            Ok(vectors)
        },
    )
}

pub(crate) fn decode_vector(buffer: &[u8; DIMENSIONS * 4]) -> io::Result<Vec<f32>> {
    let vector: Vec<_> = buffer
        .chunks_exact(4)
        .map(|bytes| f32::from_le_bytes(bytes.try_into().unwrap()))
        .collect();
    let norm: f32 = vector.iter().map(|value| value * value).sum();
    if !(0.98..=1.02).contains(&norm) {
        return Err(io::Error::other("Vecteur SigLIP 2 invalide."));
    }
    Ok(vector)
}

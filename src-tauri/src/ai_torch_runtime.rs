//! Optional PyTorch environments. A runtime is isolated from model weights and indexes.
use crate::external_process::{background_command, python_command, python_program};
use std::{
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    process::Command,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

use crate::export_process::{drain_bounded, run};
use sha2::{Digest, Sha256};

pub(crate) const DEVICE_WORKER: &str = include_str!("../../workers/semantic/torch_device.py");
static ACTIVE: AtomicBool = AtomicBool::new(false);

pub(crate) struct Reservation(());

impl Drop for Reservation {
    fn drop(&mut self) {
        ACTIVE.store(false, Ordering::Release);
    }
}

pub(crate) fn reserve() -> Result<Reservation, String> {
    ACTIVE
        .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
        .map(|_| Reservation(()))
        .map_err(|_| "Une autre analyse utilise déjà PyTorch.".into())
}

#[derive(Clone, Copy)]
pub(crate) enum Backend {
    Cpu,
    Cuda,
}

impl Backend {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Cpu => "cpu",
            Self::Cuda => "cuda",
        }
    }

    fn index(self) -> &'static str {
        match self {
            Self::Cpu => "https://download.pytorch.org/whl/cpu",
            Self::Cuda => "https://download.pytorch.org/whl/cu128",
        }
    }
}

pub(crate) fn cuda_path(root: &Path) -> PathBuf {
    root.join("ai-torch-cu128")
}

pub(crate) fn cpu_path(root: &Path) -> PathBuf {
    root.join("ai-torch-cpu")
}

pub(crate) fn cpu_python(root: &Path) -> PathBuf {
    let shared = python(&cpu_path(root));
    if shared.is_file() {
        shared
    } else {
        crate::semantic_model::cpu_python(root)
    }
}

pub(crate) fn check_backend(
    python: PathBuf,
    backend: Backend,
    check: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    if !python.is_file() {
        return Err(format!(
            "Runtime PyTorch {} absent.",
            backend.name().to_uppercase()
        ));
    }
    let versions = match backend {
        Backend::Cpu => "('2.8.0+cpu', '2.13.0+cpu')",
        Backend::Cuda => "('2.8.0+cu128', '2.11.0+cu128')",
    };
    let script = format!(
        "{DEVICE_WORKER}\nimport safetensors, numpy\nfrom PIL import Image\nassert torch.__version__ in {versions}\nassert numpy.__version__ == '2.2.6'\ndevice = select_device('{}')\nassert (torch.ones(1, device=device) + 1).item() == 2",
        backend.name()
    );
    let mut command = python_command(python);
    command.args(["-I", "-B", "-c", &script]);
    run(
        &mut command,
        "Vérification du runtime PyTorch",
        Some(Duration::from_secs(45)),
        check,
        discard_stdout,
    )
}

pub(crate) fn install_for_cuts(
    root: &Path,
    backend: Backend,
    check: &impl Fn() -> Result<(), String>,
    stage: &impl Fn(&'static str),
) -> Result<(), String> {
    let _runtime = reserve()?;
    let (existing, destination, requirements) = match backend {
        Backend::Cpu => (
            cpu_python(root),
            cpu_path(root),
            include_str!("../../workers/semantic/requirements.lock"),
        ),
        Backend::Cuda => (
            python(&cuda_path(root)),
            cuda_path(root),
            include_str!("../../workers/semantic/requirements-cu128.lock"),
        ),
    };
    let existing_root = if existing == python(&destination) {
        destination.clone()
    } else {
        crate::semantic_model::path(root)
    };
    stage("verify");
    if matches_lock(&existing_root, requirements) && check_backend(existing, backend, check).is_ok()
    {
        return Ok(());
    }
    check()?;
    let staged = crate::semantic_model::Scratch::new(root)?;
    let lock = staged.0.join("requirements.lock");
    fs::write(&lock, requirements).map_err(|e| e.to_string())?;
    prepare(root, &staged.0, &lock, backend, check, stage)?;
    stage("verify");
    check_backend(python(&staged.0), backend, check)?;
    check()?;
    crate::analysis_worker::SEMANTIC.retire();
    crate::analysis_worker::CUTS.retire();
    crate::analysis_worker::TAGGER.retire();
    publish_environment(&staged, destination)
}

// Inventory must remain cheap. A matching lock is a version hint, not a
// substitute for the model digest and inference checks during repair.
pub(crate) fn matches_lock(root: &Path, expected: &str) -> bool {
    let file = root.join("requirements.lock");
    if !fs::symlink_metadata(&file)
        .is_ok_and(|m| m.is_file() && m.len() <= 2 * expected.len() as u64)
    {
        return false;
    }
    fs::read_to_string(file).is_ok_and(|actual| actual.lines().eq(expected.lines()))
}

/// Replace an application-managed environment only after validating its replacement.
pub(crate) fn publish_environment(
    staged: &crate::semantic_model::Scratch,
    destination: PathBuf,
) -> Result<(), String> {
    if !destination.exists() {
        return fs::rename(&staged.0, destination).map_err(|e| e.to_string());
    }
    let backup = destination.with_extension(format!("backup-{}", uuid::Uuid::new_v4()));
    fs::rename(&destination, &backup).map_err(|e| e.to_string())?;
    if let Err(error) = fs::rename(&staged.0, &destination) {
        return match fs::rename(&backup, &destination) {
            Ok(()) => Err(error.to_string()),
            Err(restore) => Err(format!(
                "Publication impossible ({error}). Ancien environnement conservé dans {} ({restore}).",
                backup.display()
            )),
        };
    }
    let _ = fs::remove_dir_all(backup);
    Ok(())
}

pub(crate) fn command_uv(
    root: &Path,
    scratch: &Path,
    check: &impl Fn() -> Result<(), String>,
) -> Result<Command, String> {
    let (target, archive, member, bytes, digest) = if cfg!(windows) {
        (
            "x86_64-pc-windows-msvc",
            "uv-x86_64-pc-windows-msvc.zip",
            "uv.exe",
            15_567_875,
            "edd61f7f5728a56cc62455386661860bdfc7bab65872f39b0c25bdcc1d8e1beb",
        )
    } else {
        (
            "x86_64-unknown-linux-gnu",
            "uv-x86_64-unknown-linux-gnu.tar.gz",
            "uv-x86_64-unknown-linux-gnu/uv",
            17_068_176,
            "a7fbaff2b9a271d85c1bdb540941090fd1ce011797b4abeb48e4dcd39c2471d5",
        )
    };
    let downloads = root.join("python-downloads");
    fs::create_dir_all(&downloads).map_err(|e| e.to_string())?;
    let cached = downloads.join(format!("uv-0.13.9-{target}"));
    let local = scratch.join(archive);
    // Extract the exact snapshot whose checksum was checked.
    if fs::symlink_metadata(&cached).is_ok_and(|m| m.is_file() && m.len() == bytes) {
        fs::copy(&cached, &local).map_err(|e| e.to_string())?;
    }
    let verified = |path: &Path| -> Result<bool, String> {
        let Ok(file) = fs::File::open(path) else {
            return Ok(false);
        };
        let mut input = file.take(bytes + 1);
        let mut hash = Sha256::new();
        let mut buffer = [0; 64 * 1024];
        let mut size = 0;
        loop {
            check()?;
            let len = input.read(&mut buffer).map_err(|e| e.to_string())?;
            if len == 0 {
                break;
            }
            size += len as u64;
            hash.update(&buffer[..len]);
        }
        Ok(size == bytes && format!("{:x}", hash.finalize()) == digest)
    };
    if !verified(&local)? {
        crate::pack_download::fetch(
            &root.join("pack-downloads"),
            "curl",
            &scratch.join("uv-payload"),
            crate::pack_download::Package {
                url: &format!("https://github.com/astral-sh/uv/releases/download/0.13.9/{archive}"),
                bytes,
                sha256: digest,
                timeout: Duration::from_secs(300),
            },
            check,
            |_, _| {},
        )?;
        fs::copy(scratch.join("uv-payload"), &local).map_err(|error| error.to_string())?;
        if !verified(&local)? {
            return Err(
                "L’archive de l’installateur Python ne correspond pas à son empreinte SHA-256."
                    .into(),
            );
        }
        let temporary = scratch.join("verified-uv-archive");
        fs::copy(&local, &temporary).map_err(|e| e.to_string())?;
        if cached.exists() {
            fs::remove_file(&cached).map_err(|error| error.to_string())?;
        }
        fs::rename(temporary, cached).map_err(|e| e.to_string())?;
        crate::pack_download::forget(&root.join("pack-downloads"), digest);
    }
    let mut tar = background_command("tar");
    tar.env_remove("TAR_OPTIONS")
        .current_dir(scratch)
        .arg("-xf")
        .arg(&local)
        .arg(member);
    run(
        &mut tar,
        "Extraction de l’installateur Python vérifié",
        Some(Duration::from_secs(30)),
        check,
        discard_stdout,
    )?;
    let mut uv = background_command(scratch.join(member));
    uv.env("UV_CACHE_DIR", downloads.join("wheels"))
        .env("UV_PYTHON_INSTALL_DIR", root.join("managed-python"));
    Ok(uv)
}

pub(crate) fn python(root: &Path) -> PathBuf {
    root.join(if cfg!(windows) {
        "venv/Scripts/python.exe"
    } else {
        "venv/bin/python"
    })
}

pub(crate) fn discard_stdout(stdout: std::process::ChildStdout) -> io::Result<()> {
    drain_bounded(stdout, 0).map(|_| ())
}

pub(crate) fn prepare(
    root: &Path,
    staging: &Path,
    lock: &Path,
    backend: Backend,
    check: &impl Fn() -> Result<(), String>,
    stage: &impl Fn(&'static str),
) -> Result<(), String> {
    stage("runtime");
    let installer = crate::semantic_model::Scratch::new(root)?;
    let setup = command_uv(root, &installer.0, check)?;
    prepare_vision_environment(&setup, staging, lock, Some(backend), check, stage)
}

pub(crate) fn prepare_vision_environment(
    uv: &Command,
    staging: &Path,
    lock: &Path,
    backend: Option<Backend>,
    check: &impl Fn() -> Result<(), String>,
    stage: &impl Fn(&'static str),
) -> Result<(), String> {
    prepare_python(uv, staging, lock, backend, "3.11.18", check, stage)
}

pub(crate) fn prepare_environment(
    uv: &Command,
    staging: &Path,
    lock: &Path,
    backend: Option<Backend>,
    check: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    prepare_python(uv, staging, lock, backend, "3.10.22", check, &|_| {})
}

fn prepare_python(
    uv: &Command,
    staging: &Path,
    lock: &Path,
    backend: Option<Backend>,
    version: &str,
    check: &impl Fn() -> Result<(), String>,
    stage: &impl Fn(&'static str),
) -> Result<(), String> {
    let make_command = || {
        let mut command = background_command(uv.get_program());
        command.envs(
            uv.get_envs()
                .filter_map(|(key, value)| value.map(|value| (key, value))),
        );
        command
    };
    stage("python");
    let mut setup = make_command();
    setup
        .args([
            "--no-config",
            "venv",
            "--managed-python",
            "--relocatable",
            "--python",
            version,
        ])
        .arg(staging.join("venv"));
    run(
        &mut setup,
        "Préparation Python (uv)",
        Some(Duration::from_secs(1800)),
        check,
        discard_stdout,
    )?;

    stage("dependencies");
    let mut deps = make_command();
    deps.args([
        "--no-config",
        "pip",
        "sync",
        "--require-hashes",
        "--only-binary",
        ":all:",
    ]);
    if let Some(backend) = backend {
        deps.args([
            "--index",
            backend.index(),
            "--index-strategy",
            "unsafe-best-match",
        ]);
    }
    deps.arg("--python")
        .arg(python_program(python(staging)))
        .arg(lock);
    run(
        &mut deps,
        "Installation des dépendances Python",
        Some(Duration::from_secs(1800)),
        check,
        discard_stdout,
    )?;
    Ok(())
}

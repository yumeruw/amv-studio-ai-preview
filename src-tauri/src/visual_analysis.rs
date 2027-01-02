use crate::external_process::{media_command, python_command};
use std::{
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{RwLock, RwLockReadGuard},
    time::Duration,
};

use serde::{Deserialize, Serialize};

use crate::{
    ai_torch_runtime as runtime,
    export_process::{drain_bounded, run},
    pack_download,
    semantic_model::Progress,
    semantic_model::Scratch as InstallScratch,
    transnet_weights,
};
use sha2::{Digest, Sha256};

pub(crate) const REVISION: u32 = 1;
pub(crate) const MAX_DURATION_US: i64 = 3_600_000_000;
const MAX_SAMPLES: &str = "22502";
const TRANSNET_BYTES: u64 = 30_481_608;
const TRANSNET_SHA256: &str = "e2877ef6750ccbb3f02256bb4b5f4f53035111677be641d56b9723af499f881d";
const TRANSNET_CACHE_RELATIVE: &str =
    "node_modules/.cache/amv-shot-qa/transnet/transnetv2.safetensors";
static VISUAL_USERS: RwLock<()> = RwLock::new(());

pub(crate) fn reserve() -> Result<RwLockReadGuard<'static, ()>, String> {
    VISUAL_USERS.read().map_err(|e| e.to_string())
}

fn supported() -> bool {
    cfg!(all(
        target_arch = "x86_64",
        any(windows, target_os = "linux")
    ))
}

#[derive(Debug, Deserialize, Serialize)]
pub(crate) struct VisualMetrics {
    pub(crate) intensity: Option<f32>,
    activity: Option<f32>,
    pub(crate) motion_type: Option<Motion>,
    motion_magnitude: Option<f32>,
    brightness: f32,
    contrast: f32,
    flash_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    palette: Option<Vec<(String, f32, String)>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    palette_device: Option<PaletteDevice>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    palette_preserves_color: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum PaletteDevice {
    Cpu,
    Cuda,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Motion {
    Static,
    PanLeft,
    PanRight,
    TiltUp,
    TiltDown,
    ZoomIn,
    ZoomOut,
    Shake,
}

impl VisualMetrics {
    pub(crate) fn discard_unverified_grayscale_palette(&mut self) {
        // Older hybrid workers could report luminance as RGB. Keep their other metrics and cuts.
        if !self.palette_preserves_color
            && self.palette.as_ref().is_some_and(|colors| {
                colors.iter().all(|(rgb, _, _)| {
                    let [_, r1, r2, g1, g2, b1, b2] = rgb.as_bytes() else {
                        return false;
                    };
                    r1.eq_ignore_ascii_case(g1)
                        && r1.eq_ignore_ascii_case(b1)
                        && r2.eq_ignore_ascii_case(g2)
                        && r2.eq_ignore_ascii_case(b2)
                })
            })
        {
            self.palette = None;
            self.palette_device = None;
        }
    }

    pub(crate) fn valid(&self) -> bool {
        [
            self.intensity,
            self.activity,
            self.motion_magnitude,
            Some(self.brightness),
            Some(self.contrast),
        ]
        .into_iter()
        .flatten()
        .all(|value| (0.0..=1.0).contains(&value))
            && self.palette.is_some() == self.palette_device.is_some()
            && self.palette.as_ref().is_none_or(|colors| {
                (1..=3).contains(&colors.len())
                    && colors.iter().all(|(rgb, share, label)| {
                        rgb.len() == 7
                            && rgb.starts_with('#')
                            && rgb.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
                            && (0.0..=1.0).contains(share)
                            && (1..=12).contains(&label.len())
                            && label.bytes().all(|char| char.is_ascii_lowercase())
                    })
            })
    }
}

pub(crate) struct Scratch(pub(crate) PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn installed_runtimes(root: &Path) -> impl Iterator<Item = (PathBuf, PathBuf)> + '_ {
    let (python, packages) = if cfg!(windows) {
        ("Scripts/python.exe", "Lib/site-packages")
    } else {
        ("bin/python", "lib/python3.10/site-packages")
    };
    ["visual-python/venv", "music-python/venv"]
        .into_iter()
        .filter_map(move |path| {
            let venv = root.join(path);
            let python = venv.join(python);
            let packages = venv.join(packages);
            (python.is_file()
                && packages
                    .join("opencv_python_headless-4.11.0.86.dist-info/RECORD")
                    .is_file())
            .then_some((python, packages))
        })
}

pub(crate) fn runtime(root: &Path) -> Option<(PathBuf, PathBuf)> {
    installed_runtimes(root).next()
}

fn smoke(python: &Path, check: &impl Fn() -> Result<(), String>) -> Result<(), String> {
    let mut command = python_command(python);
    command.args(["-I", "-B", "-c", "import cv2, numpy; assert cv2.__version__ == '4.11.0'; assert numpy.__version__ == '2.2.6'; cv2.resize(numpy.zeros((4, 4), numpy.uint8), (2, 2))"]);
    run(
        &mut command,
        "Vérification OpenCV",
        Some(Duration::from_secs(30)),
        check,
        runtime::discard_stdout,
    )
}

pub(crate) fn install(root: &Path, check: &impl Fn() -> Result<(), String>) -> Result<(), String> {
    if !supported() {
        return Err("Le module visuel est disponible sur Windows et Linux x86-64.".into());
    }
    let _runtime = runtime::reserve()?;
    if visual_ready(root, check) {
        return Ok(());
    }
    check()?;
    let staged = InstallScratch::new(root)?;
    let installer = InstallScratch::new(root)?;
    let lock = staged.0.join("requirements.lock");
    let numpy = include_str!("../../workers/music/requirements.lock")
        .split("\n")
        .skip_while(|line| !line.starts_with("numpy==2.2.6 "))
        .take_while(|line| {
            !line.is_empty() && (line.starts_with("numpy==") || line.starts_with("    --hash"))
        })
        .collect::<Vec<_>>()
        .join("\n");
    if numpy.is_empty() {
        return Err("Entrée NumPy verrouillée introuvable.".into());
    }
    fs::write(
        &lock,
        format!(
            "{numpy}\n{}",
            include_str!("../../workers/visual/requirements.lock")
        ),
    )
    .map_err(|e| e.to_string())?;
    let uv = runtime::command_uv(root, &installer.0, check)?;
    runtime::prepare_environment(&uv, &staged.0, &lock, None, check)?;
    smoke(&runtime::python(&staged.0), check)?;
    check()?;
    let _exclusive = VISUAL_USERS.try_write().map_err(
        |_| "Une analyse visuelle est en cours. Terminez-la avant de réparer le module.",
    )?;
    crate::analysis_worker::CUTS.retire();
    runtime::publish_environment(&staged, root.join("visual-python"))
}

fn visual_ready(root: &Path, check: &impl Fn() -> Result<(), String>) -> bool {
    runtime(root).is_some_and(|(python, _)| smoke(&python, check).is_ok())
}

#[derive(Serialize)]
pub(crate) struct VisualSetupStatus {
    supported: bool,
    present: bool,
    ready: bool,
    verified: bool,
}

#[tauri::command]
pub(crate) async fn visual_setup_status(
    app: tauri::AppHandle,
    inventory_only: Option<bool>,
) -> Result<VisualSetupStatus, String> {
    let root = crate::store_path::dir(&app, "local-data")?;
    let verified = !inventory_only.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || VisualSetupStatus {
        supported: supported(),
        present: root.join("visual-python").exists() || runtime(&root).is_some(),
        ready: verified && visual_ready(&root, &|| Ok(())),
        verified,
    })
    .await
    .map_err(|error| error.to_string())
}

pub(crate) fn supported_hybrid() -> bool {
    supported()
}

pub(crate) fn weights(root: &Path) -> PathBuf {
    root.join("transnetv2/transnetv2.safetensors")
}

fn checked_weights(
    source: &Path,
    mut staged: impl Write,
    check: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    if !fs::symlink_metadata(source).is_ok_and(|m| m.is_file() && m.len() == TRANSNET_BYTES) {
        return Err("Poids TransNetV2 absents ou de taille incorrecte.".into());
    }
    let mut input = fs::File::open(source)
        .map_err(|e| e.to_string())?
        .take(TRANSNET_BYTES + 1);
    let mut buffer = [0; 64 * 1024];
    let mut hash = Sha256::new();
    let mut size = 0;
    loop {
        check()?;
        let len = input.read(&mut buffer).map_err(|e| e.to_string())?;
        if len == 0 {
            break;
        }
        size += len as u64;
        hash.update(&buffer[..len]);
        staged
            .write_all(&buffer[..len])
            .map_err(|e| e.to_string())?;
    }
    if size != TRANSNET_BYTES || format!("{:x}", hash.finalize()) != TRANSNET_SHA256 {
        return Err("Empreinte des poids TransNetV2 incorrecte.".into());
    }
    Ok(())
}

pub(crate) fn stage_weights(
    root: &Path,
    output: &Path,
    check: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    let file = fs::File::create(output).map_err(|e| e.to_string())?;
    checked_weights(&weights(root), file, check)
}

pub(crate) fn import_weights(
    root: &Path,
    input: &Path,
    check: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    if !supported_hybrid() {
        return Err("transnetUnavailable".into());
    }
    let _runtime = runtime::reserve()?;
    let destination = weights(root);
    let directory = destination.parent().expect("weights directory");
    let staged = InstallScratch::new(directory)?;
    let file = staged.0.join("transnetv2.safetensors");
    let mut output = fs::File::create(&file).map_err(|e| e.to_string())?;
    checked_weights(input, &mut output, check)?;
    output.sync_all().map_err(|e| e.to_string())?;
    drop(output);
    check()?;
    crate::analysis_worker::CUTS.retire();
    crate::publish_temp_file(&file, &destination).map_err(|e| e.to_string())
}

fn cached_transnet_weights() -> Option<PathBuf> {
    if !cfg!(debug_assertions) {
        return None;
    }
    let mut roots = Vec::new();
    if let Ok(directory) = std::env::current_dir() {
        roots.push(directory);
    }
    if let Ok(executable) = std::env::current_exe() {
        roots.extend(executable.ancestors().take(7).map(Path::to_path_buf));
    }
    roots.dedup();
    roots
        .into_iter()
        .map(|root| root.join(TRANSNET_CACHE_RELATIVE))
        .find(|path| checked_weights(path, io::sink(), &|| Ok(())).is_ok())
}

// Custom builds can supply the exact preconverted artifact. Public builds
// default to the author's checkpoint and convert it locally.
fn transnet_download_url() -> Option<&'static str> {
    let url = option_env!("AMV_TRANSNETV2_WEIGHTS_URL")?;
    let parsed = reqwest::Url::parse(url).ok()?;
    (url.starts_with("https://")
        && parsed.host_str().is_some()
        && parsed.username().is_empty()
        && parsed.password().is_none())
    .then_some(url)
}

pub(crate) fn install_weights(
    root: &Path,
    check: &impl Fn() -> Result<(), String>,
    report: &tauri::ipc::Channel<Progress>,
) -> Result<(), String> {
    if !supported_hybrid() {
        return Err("transnetUnavailable".into());
    }
    check()?;
    if checked_weights(&weights(root), io::sink(), check).is_ok() {
        return Ok(());
    }
    check()?;
    if let Some(source) = cached_transnet_weights() {
        return import_weights(root, &source, check);
    }
    download_weights(root, transnet_download_url(), check, report)
}

fn download_weights(
    root: &Path,
    preconverted_url: Option<&str>,
    check: &impl Fn() -> Result<(), String>,
    report: &tauri::ipc::Channel<Progress>,
) -> Result<(), String> {
    let scratch = InstallScratch::new(root)?;
    let download = scratch.0.join("download");
    let (url, size, digest) = match preconverted_url {
        Some(url) => (url, TRANSNET_BYTES, TRANSNET_SHA256),
        None => (
            transnet_weights::URL,
            transnet_weights::BYTES,
            transnet_weights::SHA256,
        ),
    };
    let cache = root.join("pack-downloads");
    pack_download::fetch(
        &cache,
        "curl",
        &download,
        pack_download::Package {
            url,
            bytes: size,
            sha256: digest,
            timeout: Duration::from_secs(600),
        },
        check,
        |stage, completed| {
            let _ = report.send(Progress {
                stage,
                completed,
                total: Some(size),
                device: None,
            });
        },
    )?;
    if preconverted_url.is_some() {
        import_weights(root, &download, check)?;
    } else {
        let output = scratch.0.join("transnetv2.safetensors");
        transnet_weights::convert(&download, &output, check)?;
        import_weights(root, &output, check)?;
    }
    pack_download::forget(&cache, digest);
    Ok(())
}

pub(crate) fn uninstall_weights(
    root: &Path,
    check: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    if !supported_hybrid() {
        return Err("transnetUnavailable".into());
    }
    let _runtime = runtime::reserve()?;
    check()?;
    crate::analysis_worker::CUTS.retire();
    match fs::remove_file(weights(root)) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.to_string()),
    }
    pack_download::forget(&root.join("pack-downloads"), TRANSNET_SHA256);
    pack_download::forget(&root.join("pack-downloads"), transnet_weights::SHA256);
    Ok(())
}

#[derive(Serialize)]
pub(crate) struct CutsStatus {
    inventory_only: bool,
    supported: bool,
    ffmpeg_error: Option<String>,
    visual_error: Option<String>,
    nvdec_error: Option<String>,
    hybrid_supported: bool,
    cached_weights_available: bool,
    download_weights_available: bool,
    weights_present: bool,
    weights_error: Option<String>,
    cpu_error: Option<String>,
    cpu_update_available: bool,
    cuda_error: Option<String>,
}

pub(crate) fn inventory(root: &Path) -> CutsStatus {
    scoped_status(root, Probe::Inventory, &|| Ok(()))
}

#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Probe {
    Full,
    Inventory,
    Hardware,
    Motion,
    AdvancedCpu,
    AdvancedNvidia,
    HybridCpu,
    HybridNvidia,
    HybridAuto,
}

fn scoped_status(root: &Path, probe: Probe, check: &impl Fn() -> Result<(), String>) -> CutsStatus {
    let inventory_only = probe == Probe::Inventory;
    let hybrid = matches!(
        probe,
        Probe::Full | Probe::HybridCpu | Probe::HybridNvidia | Probe::HybridAuto
    );
    let gpu = matches!(
        probe,
        Probe::Full
            | Probe::Hardware
            | Probe::AdvancedNvidia
            | Probe::HybridNvidia
            | Probe::HybridAuto
    );
    let tools = || -> Result<(), String> {
        for tool in ["ffmpeg", "ffprobe"] {
            run(
                media_command(tool)?.arg("-version"),
                tool,
                Some(Duration::from_secs(5)),
                check,
                runtime::discard_stdout,
            )?;
        }
        Ok(())
    };
    let ffmpeg_error = if inventory_only || probe == Probe::Motion {
        None
    } else {
        tools().err()
    };
    let hybrid_supported = supported_hybrid();
    let visual_error = match runtime(root) {
        Some(_) if inventory_only || probe == Probe::Hardware => None,
        Some((python, _)) => smoke(&python, check).err(),
        None => Some("Module visuel Python et OpenCV absent.".into()),
    };
    let weights_present = hybrid_supported && weights(root).is_file();
    let nvdec_error = if gpu {
        ffmpeg_error
            .clone()
            .or_else(|| nvdec_probe(root, check).err())
    } else {
        None
    };
    let backend = |python: PathBuf, device, needed| {
        if !hybrid_supported {
            return None;
        }
        if inventory_only {
            return (!python.is_file()).then(|| "Runtime PyTorch absent.".to_owned());
        }
        if needed {
            runtime::check_backend(python, device, check).err()
        } else {
            None
        }
    };
    let cuda_error = backend(
        runtime::python(&runtime::cuda_path(root)),
        runtime::Backend::Cuda,
        probe == Probe::Hardware
            || (hybrid && gpu && (probe != Probe::HybridAuto || nvdec_error.is_none())),
    );
    let cpu_error = backend(
        runtime::cpu_python(root),
        runtime::Backend::Cpu,
        matches!(probe, Probe::Full | Probe::HybridCpu)
            || (probe == Probe::HybridAuto && (nvdec_error.is_some() || cuda_error.is_some())),
    );
    CutsStatus {
        inventory_only,
        supported: supported(),
        nvdec_error,
        ffmpeg_error,
        visual_error,
        hybrid_supported,
        cached_weights_available: hybrid_supported
            && probe == Probe::Full
            && cached_transnet_weights().is_some(),
        download_weights_available: hybrid_supported,
        weights_present,
        weights_error: if hybrid && hybrid_supported {
            checked_weights(&weights(root), io::sink(), check).err()
        } else {
            (hybrid_supported && !weights_present).then(|| "Poids TransNetV2 absents.".to_owned())
        },
        cpu_error,
        cpu_update_available: hybrid_supported
            && runtime::python(&runtime::cpu_path(root)).is_file()
            && !runtime::matches_lock(
                &runtime::cpu_path(root),
                include_str!("../../workers/semantic/requirements.lock"),
            ),
        cuda_error,
    }
}

fn nvdec_probe(root: &Path, check: &impl Fn() -> Result<(), String>) -> Result<(), String> {
    let work = InstallScratch::new(root)?;
    let clip = work.0.join("nvdec.m2v");
    let mut encode = media_command("ffmpeg")?;
    encode
        .args([
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=size=256x144:rate=24",
            "-frames:v",
            "3",
            "-c:v",
            "mpeg2video",
            "-f",
            "mpeg2video",
        ])
        .arg(&clip);
    run(
        &mut encode,
        "Préparation de l’essai NVDEC",
        Some(Duration::from_secs(10)),
        check,
        runtime::discard_stdout,
    )?;
    let mut decode = media_command("ffmpeg")?;
    decode
        .args([
            "-v",
            "error",
            "-xerror",
            "-hwaccel",
            "cuda",
            "-hwaccel_output_format",
            "cuda",
            "-i",
        ])
        .arg(clip)
        .args([
            "-vf",
            "hwdownload,format=nv12",
            "-frames:v",
            "1",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "nv12",
            "-",
        ]);
    let size = run(
        &mut decode,
        "Essai de décodage NVIDIA NVDEC",
        Some(Duration::from_secs(15)),
        check,
        |pipe| {
            drain_bounded(pipe, 256 * 144 * 3 / 2)
                .map(|(bytes, overflow)| (!overflow).then_some(bytes.len()))
        },
    )?;
    if size != Some(256 * 144 * 3 / 2) {
        return Err("L’essai NVDEC n’a produit aucune image complète.".into());
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn visual_tools_status(
    app: tauri::AppHandle,
    probe: Option<Probe>,
) -> Result<CutsStatus, String> {
    let root = crate::store_path::dir(&app, "local-data")?;
    tauri::async_runtime::spawn_blocking(move || {
        scoped_status(&root, probe.unwrap_or(Probe::Full), &|| Ok(()))
    })
    .await
    .map_err(|e| e.to_string())
}

pub(crate) fn scratch(cache: &Path) -> Result<Scratch, String> {
    fs::create_dir_all(cache).map_err(|e| e.to_string())?;
    let path = cache.join(format!("visual-work-{}", uuid::Uuid::new_v4()));
    #[cfg(unix)]
    let builder = {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = fs::DirBuilder::new();
        builder.mode(0o700);
        builder
    };
    #[cfg(not(unix))]
    let builder = fs::DirBuilder::new();
    builder.create(&path).map_err(|e| e.to_string())?;
    Ok(Scratch(path))
}

pub(crate) fn write_worker_files(scratch: &Path) -> Result<(), String> {
    for (name, contents) in [
        ("worker.py", include_str!("../../workers/visual/worker.py")),
        (
            "amv_tools_analysis.py",
            include_str!("../../workers/visual/amv_tools_analysis.py"),
        ),
    ] {
        fs::write(scratch.join(name), contents).map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub(crate) fn analyze(
    source: &Path,
    root: &Path,
    cache: &Path,
    bounds: &[(i64, i64)],
    input_options: &[&str],
    check: &impl Fn() -> Result<(), String>,
    report: impl FnOnce(),
) -> Result<Option<Vec<Option<VisualMetrics>>>, String> {
    let _visual = reserve()?;
    let Some((python, _)) = runtime(root) else {
        return Ok(None);
    };
    if bounds.last().is_none_or(|scene| scene.1 > MAX_DURATION_US) {
        return Err("L’analyse du mouvement est limitée à une heure par vidéo.".into());
    }
    check()?;
    let scratch = scratch(cache)?;
    let started = std::time::Instant::now();
    let mut probe = media_command("ffprobe")?;
    probe
        .args(["-v", "error"])
        .args(input_options)
        .args([
            "-show_entries",
            "format=start_time",
            "-of",
            "default=nw=1:nk=1",
        ])
        .arg(source);
    let origin = run(
        &mut probe,
        "FFprobe (origine vidéo)",
        Some(Duration::from_secs(30)),
        check,
        |pipe| drain_bounded(pipe, 64).map(|(bytes, _)| bytes),
    )?;
    crate::analysis_worker::profile("Search+ · FFprobe", started);
    let origin = std::str::from_utf8(&origin)
        .ok()
        .and_then(|s| crate::shot_analysis::micros(s.trim()))
        .unwrap_or(0);

    let mut decode = media_command("ffmpeg")?;
    decode.current_dir(&scratch.0)
        .args(["-nostdin", "-v", "error", "-xerror", "-copyts", "-threads", "2"])
        .args(input_options).arg("-i").arg(source)
        .args(["-map", "0:V:0", "-an", "-sn", "-dn", "-filter_threads", "1",
            "-vf", "select='isnan(prev_selected_t)+gte(t-prev_selected_t,0.159999)',scale=160:90:force_original_aspect_ratio=decrease:flags=area,format=gray,settb=AVTB,metadata=add:key=amv.sample:value=1,metadata=print:key=amv.sample:file=timestamps.txt:direct=1",
            "-fps_mode", "passthrough", "-frames:v", MAX_SAMPLES,
            "-c:v", "pgm", "-threads", "1", "-f", "image2pipe", "-n", "samples.pgm"]);
    report();
    let started = std::time::Instant::now();
    run(
        &mut decode,
        "FFmpeg (échantillons visuels)",
        Some(Duration::from_secs(600)),
        check,
        |pipe| drain_bounded(pipe, 0).map(|_| ()),
    )?;
    crate::analysis_worker::profile("Search+ · décodage et extraction", started);
    check()?;
    let write = |name: &str, contents: &[u8]| {
        fs::write(scratch.0.join(name), contents).map_err(|e| e.to_string())
    };
    write_worker_files(&scratch.0)?;
    write(
        "scenes.json",
        &serde_json::to_vec(&(origin, bounds)).map_err(|e| e.to_string())?,
    )?;
    let mut worker = python_command(python);
    worker
        .current_dir(&scratch.0)
        .env("OPENBLAS_NUM_THREADS", "1")
        .args(["-I", "-B", "worker.py"]);
    let started = std::time::Instant::now();
    let bytes = run(
        &mut worker,
        "Analyse du mouvement",
        Some(Duration::from_secs(600)),
        check,
        |pipe| {
            let (bytes, truncated) = drain_bounded(pipe, 8 * 1024 * 1024)?;
            if truncated {
                return Err(io::Error::other("Résultats visuels trop volumineux."));
            }
            Ok(bytes)
        },
    )?;
    crate::analysis_worker::profile("Search+ · processus Python et calcul", started);
    let metrics: Vec<Option<VisualMetrics>> =
        serde_json::from_slice(&bytes).map_err(|e| format!("Résultats visuels invalides : {e}"))?;
    if metrics.len() != bounds.len() || !metrics.iter().flatten().all(VisualMetrics::valid) {
        return Err("Les résultats visuels ne correspondent pas aux plans.".into());
    }
    Ok(Some(metrics))
}

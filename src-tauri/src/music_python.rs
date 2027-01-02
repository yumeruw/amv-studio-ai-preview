use crate::external_process::python_command;
use crate::{ai_torch_runtime as runtime, semantic_model};
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

use serde::Deserialize;

use super::{Intensity, MusicAnalysis, MusicSection, Onset, RhythmEngine, decode_audio_command};
use crate::export_process::{drain_bounded, run};

pub(crate) const UNAVAILABLE: &str = "librosaUnavailable";
const LOCK: &str = include_str!("../../workers/music/requirements.lock");

pub(crate) fn supported() -> bool {
    cfg!(all(
        target_arch = "x86_64",
        any(windows, target_os = "linux")
    ))
}

fn verify(root: &Path, check: &impl Fn() -> Result<(), String>) -> Result<(), String> {
    let python = runtime::python(root);
    if !python.is_file() {
        return Err(UNAVAILABLE.into());
    }
    let mut command = python_command(python);
    command
        .env("NUMBA_CACHE_DIR", root.join("numba"))
        .env("OPENBLAS_NUM_THREADS", "2")
        .env("NUMBA_NUM_THREADS", "2");
    command.args([
        "-I",
        "-B",
        "-c",
        concat!(
            "import sys, librosa, numpy as np, scipy.signal, soundfile, numba\n",
            "assert sys.version_info[:2] == (3, 10) and librosa.__version__ == '0.11.0'\n",
            "assert np.isfinite(librosa.feature.rms(y=np.ones(4096, dtype=np.float32))).all()\n",
            "assert scipy.signal.find_peaks([0, 1, 0])[0].tolist() == [1]\n",
        ),
    ]);
    run(
        &mut command,
        "Vérification Librosa",
        Some(Duration::from_secs(60)),
        check,
        runtime::discard_stdout,
    )
}

#[derive(serde::Serialize)]
pub(crate) struct Status {
    supported: bool,
    present: bool,
    verified: bool,
    ready: bool,
    details: Option<String>,
}

fn inspect(root: &Path, inventory_only: bool) -> Status {
    let root = root.join("music-python");
    let present = root.join("venv").exists();
    let verification = (present && !inventory_only).then(|| verify(&root, &|| Ok(())));
    Status {
        supported: supported(),
        present,
        verified: verification.is_some(),
        ready: matches!(verification, Some(Ok(()))),
        details: verification
            .and_then(Result::err)
            .filter(|error| error != UNAVAILABLE),
    }
}

#[tauri::command]
pub(crate) async fn librosa_status(
    app: tauri::AppHandle,
    inventory_only: Option<bool>,
) -> Result<Status, String> {
    let root = crate::store_path::dir(&app, "local-data")?;
    tauri::async_runtime::spawn_blocking(move || inspect(&root, inventory_only.unwrap_or(false)))
        .await
        .map_err(|error| error.to_string())
}

pub(crate) fn install(
    root: &Path,
    check: &impl Fn() -> Result<(), String>,
    report: &impl Fn(&'static str),
) -> Result<(), String> {
    let destination = root.join("music-python");
    if verify(&destination, check).is_ok() {
        return Ok(());
    }
    if !supported() {
        return Err(UNAVAILABLE.into());
    }
    check()?;
    let installer = semantic_model::Scratch::new(root)?;
    let staged = semantic_model::Scratch::new(root)?;
    let lock = installer.0.join("requirements.lock");
    fs::write(&lock, LOCK).map_err(|error| error.to_string())?;
    report("download");
    let uv = runtime::command_uv(root, &installer.0, check)?;
    report("runtime");
    runtime::prepare_environment(&uv, &staged.0, &lock, None, check)?;
    report("verify");
    verify(&staged.0, check)?;
    check()?;
    runtime::publish_environment(&staged, destination)
}

const FILES: &[(&str, &str)] = &[
    ("worker.py", include_str!("../../workers/music/worker.py")),
    (
        "amv_tools/analysis.py",
        include_str!("../../workers/music/amv_tools/analysis.py"),
    ),
    (
        "amv_tools/audio.py",
        include_str!("../../workers/music/amv_tools/audio.py"),
    ),
    (
        "amv_tools/beatthis.py",
        include_str!("../../workers/music/amv_tools/beatthis.py"),
    ),
];

struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[derive(Deserialize)]
struct Output {
    duration_ms: u64,
    bpm: Option<f64>,
    beats_ms: Vec<u64>,
    downbeats_ms: Vec<u64>,
    onsets_ms: Vec<u64>,
    strong_onsets_ms: Vec<u64>,
    drops_ms: Vec<u64>,
    sections: Vec<Section>,
    energy: Energy,
    waveform: Vec<f32>,
}

fn decode_result(bytes: &[u8]) -> Result<Output, String> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Failure {
        error: String,
    }

    match serde_json::from_slice::<Output>(bytes) {
        Ok(result) => Ok(result),
        Err(_)
            if serde_json::from_slice::<Failure>(bytes).is_ok_and(|e| e.error == UNAVAILABLE) =>
        {
            Err(UNAVAILABLE.into())
        }
        Err(error) => Err(format!("Résultats Librosa invalides : {error}")),
    }
}

#[derive(Deserialize)]
struct Section {
    #[serde(rename = "type")]
    kind: String,
    start_ms: u64,
    end_ms: u64,
}

#[derive(Deserialize)]
struct Energy {
    step_ms: u64,
    values: Vec<f32>,
}

pub(super) fn analyze(
    source: &Path,
    root: &Path,
    check: &impl Fn() -> Result<(), String>,
    report: &impl Fn(&'static str),
) -> Result<MusicAnalysis, String> {
    let python = runtime::python(&root.join("music-python"));
    if !python.is_file() {
        return Err(UNAVAILABLE.into());
    }
    check()?;
    crate::validate_wave_length(source)?;
    let scratch =
        Scratch(std::env::temp_dir().join(format!("amv-python-{}", uuid::Uuid::new_v4())));
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&scratch.0)
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(unix))]
    fs::create_dir(&scratch.0).map_err(|e| e.to_string())?;
    fs::create_dir(scratch.0.join("amv_tools")).map_err(|e| e.to_string())?;
    for (name, body) in FILES {
        fs::write(scratch.0.join(name), body).map_err(|e| e.to_string())?;
    }
    let pcm = scratch.0.join("input.f32");
    report("decode");
    let mut ffmpeg = decode_audio_command(source, 22_050)?;
    ffmpeg
        .args(["-t", "1201", "-c:a", "pcm_f32le", "-f", "f32le", "-n"])
        .arg(&pcm);
    run(
        &mut ffmpeg,
        "Décodage de la musique",
        Some(Duration::from_secs(120)),
        check,
        |stdout| drain_bounded(stdout, 0).map(|_| ()),
    )?;
    report("librosa");
    let mut worker = python_command(python);
    worker
        .current_dir(&scratch.0)
        .env("OPENBLAS_NUM_THREADS", "2")
        .env("NUMBA_NUM_THREADS", "2")
        .env("NUMBA_CACHE_DIR", root.join("music-python").join("numba"))
        .args(["-I", "-B", "worker.py"])
        .arg(&pcm);
    let (bytes, truncated) = run(
        &mut worker,
        "Analyse Librosa",
        Some(Duration::from_secs(180)),
        check,
        |stdout| drain_bounded(stdout, 4 * 1024 * 1024),
    )?;
    if truncated {
        return Err("Les résultats Librosa dépassent la taille autorisée.".into());
    }
    let result = decode_result(&bytes)?;
    let seconds = |ms| ms as f64 / 1_000.0;
    let duration = result.duration_ms;
    let decoded_seconds =
        fs::metadata(&pcm).map_err(|e| e.to_string())?.len() as f64 / (4.0 * 22_050.0);
    let times = |marks: Vec<u64>| {
        marks
            .into_iter()
            .filter(|ms| *ms <= duration)
            .map(seconds)
            .collect()
    };
    let accents: std::collections::HashSet<_> = result.strong_onsets_ms.into_iter().collect();
    Ok(MusicAnalysis {
        duration_seconds: decoded_seconds,
        bpm: result.bpm.filter(|value| value.is_finite() && *value > 0.0),
        onsets: result
            .onsets_ms
            .into_iter()
            .filter(|ms| *ms <= duration)
            .map(|ms| Onset {
                time_seconds: seconds(ms),
                accent: accents.contains(&ms),
                strength: None,
            })
            .collect(),
        beats_seconds: times(result.beats_ms),
        downbeats_seconds: times(result.downbeats_ms),
        intensity: result
            .energy
            .values
            .into_iter()
            .enumerate()
            .map(|(index, rms)| Intensity {
                time_seconds: index as f64 * seconds(result.energy.step_ms),
                rms,
            })
            .collect(),
        rhythm_engine: RhythmEngine::Librosa,
        fallback_reason: None,
        sections: result
            .sections
            .into_iter()
            .filter(|section| section.start_ms < section.end_ms && section.end_ms <= duration)
            .map(|section| MusicSection {
                start_seconds: seconds(section.start_ms),
                end_seconds: seconds(section.end_ms),
                kind: section.kind,
            })
            .collect(),
        drops_seconds: times(result.drops_ms),
        waveform: result.waveform,
    })
}

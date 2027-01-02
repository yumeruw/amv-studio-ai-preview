//! Optional, verified model files. The desktop executable itself runs RTen in
//! an isolated, cancellable CPU child. No external program or Python is loaded.
use crate::external_process::background_command;
use crate::{ai_torch_runtime, export_process, pack_download, semantic_model::Scratch};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::ChildStdin;
use std::sync::atomic::AtomicBool;
use std::time::Duration;

use super::decode_audio_command;

const REVISION: &str = "1ae768e78f1ad83b0ed3886241dc29ffde853c40";
const MODELS: [(&str, u64, &str); 2] = [
    (
        "beat_this_small.onnx",
        10_555_592,
        "a5f8d39d989f31859454ba27afe61c5317ca95e4d9373e6853e5361b8937172f",
    ),
    (
        "mel_spectrogram.onnx",
        270_742,
        "fdd59e65c515331308e4c8841edf99972deca646bdf6197744c2a5b7755e3de9",
    ),
];
const DIRECTORY: &str = "beat-this-small-v1";
const WORKER: &str = "--amv-beat-this-worker";
const RATE: usize = 22_050;
const MAX_SECONDS: usize = 15 * 60;
const MAX_BYTES: usize = MAX_SECONDS * RATE * 2;

#[derive(Debug)]
pub(super) struct Rhythm {
    pub beats: Vec<f64>,
    pub downbeats: Vec<f64>,
}

#[derive(Deserialize, Serialize)]
struct WorkerResult {
    beats: Vec<Beat>,
    downbeats: Vec<f64>,
}

#[derive(Deserialize, Serialize)]
struct Beat {
    time: f64,
}

fn model_dir(root: &Path) -> PathBuf {
    let installed = root.join(DIRECTORY);
    // Keep local development fixtures usable. External executables are never needed.
    #[cfg(debug_assertions)]
    if !installed.exists()
        && let Some(models) = std::env::var_os("AMV_BEAT_THIS_MODELS").map(PathBuf::from)
        && models.is_absolute()
    {
        return models;
    }
    installed
}

pub(super) fn present(root: &Path) -> bool {
    let directory = model_dir(root);
    MODELS.iter().all(|(name, bytes, _)| {
        fs::symlink_metadata(directory.join(name))
            .is_ok_and(|entry| entry.is_file() && entry.len() == *bytes)
    })
}

pub(crate) fn install(
    root: &Path,
    check: &impl Fn() -> Result<(), String>,
    report: impl Fn(&'static str, u64, Option<u64>),
) -> Result<(), String> {
    let staged = Scratch::new(root)?;
    let installed = root.join(DIRECTORY);
    let cache = root.join("pack-downloads");
    let total = MODELS.iter().map(|(_, bytes, _)| bytes).sum();
    let mut done = 0;
    for (name, bytes, hash) in MODELS {
        check()?;
        let source = installed.join(name);
        let target = staged.0.join(name);
        if pack_download::verify_with_progress(&source, bytes, hash, check, |read| {
            report("verify", done + read, Some(total));
        })
        .is_ok()
        {
            pack_download::stage(&source, &target)?;
        } else {
            let url = format!(
                "https://raw.githubusercontent.com/danigb/beat-this-rs/{REVISION}/models/{name}"
            );
            pack_download::fetch(
                &cache,
                "curl",
                &target,
                pack_download::Package {
                    url: &url,
                    bytes,
                    sha256: hash,
                    timeout: Duration::from_secs(180),
                },
                check,
                |stage, bytes| report(stage, done + bytes, Some(total)),
            )?;
        }
        done += bytes;
    }
    report("test_model", 0, None);
    probe(&staged.0, check)?;
    check()?;
    ai_torch_runtime::publish_environment(&staged, installed)?;
    forget_downloads(root);
    Ok(())
}

fn forget_downloads(root: &Path) {
    for (_, _, hash) in MODELS {
        pack_download::forget(&root.join("pack-downloads"), hash);
    }
}

pub(crate) fn uninstall(root: &Path) -> Result<(), String> {
    // Only the app-managed files may be removed, never a developer's model directory.
    let directory = root.join(DIRECTORY);
    if directory.exists() {
        if !fs::symlink_metadata(&directory).is_ok_and(|entry| entry.is_dir()) {
            return Err("packInvalidDownloadPath".into());
        }
        for (name, _, _) in MODELS {
            if let Err(error) = fs::remove_file(directory.join(name))
                && error.kind() != std::io::ErrorKind::NotFound
            {
                return Err(error.to_string());
            }
        }
        let _ = fs::remove_dir(&directory);
    }
    forget_downloads(root);
    Ok(())
}

pub(super) fn verify(root: &Path) -> Result<(), String> {
    if !present(root) {
        return Err("beatThisUnavailable".into());
    }
    probe(&model_dir(root), &|| Ok(()))
}

// A short metronome exercises both models, the child protocol and peak picking.
// Nothing is played or written to disk.
fn probe(models: &Path, check: &impl Fn() -> Result<(), String>) -> Result<(), String> {
    let mut pcm = vec![0_u8; RATE * 8 * 2];
    for beat in 0..16 {
        for sample in 0..440 {
            let i = beat * RATE + 2 * sample;
            let wave = if (sample / 10) % 2 == 0 { 1 } else { -1 };
            let value = wave * ((440 - sample) as i16) * 55;
            pcm[i..i + 2].copy_from_slice(&value.to_le_bytes());
        }
    }
    let rhythm = run_worker(models, pcm, 8.0, check)?;
    if rhythm.beats.len() < 4 {
        return Err("beatThisVerificationFailed".into());
    }
    Ok(())
}

pub(super) fn analyze(
    path: &Path,
    root: &Path,
    duration: f64,
    check: &impl Fn() -> Result<(), String>,
) -> Result<Rhythm, String> {
    check()?;
    if duration > MAX_SECONDS as f64 {
        return Err("beatThisTooLong".into());
    }
    if !present(root) {
        return Err("beatThisUnavailable".into());
    }
    // No original media path crosses the worker boundary. Pipe mono signed PCM.
    let mut ffmpeg = decode_audio_command(path, RATE)?;
    ffmpeg.args(["-t", &MAX_SECONDS.to_string(), "-f", "s16le", "pipe:1"]);
    let (pcm, truncated) = export_process::run(
        &mut ffmpeg,
        "FFmpeg (Beat This!)",
        Some(Duration::from_secs(120)),
        check,
        |stdout| export_process::drain_bounded(stdout, MAX_BYTES),
    )?;
    if truncated || pcm.is_empty() || pcm.len() % 2 != 0 {
        return Err("beatThisInvalidAudio".into());
    }
    run_worker(&model_dir(root), pcm, duration, check)
}

fn worker_binary() -> Result<PathBuf, String> {
    std::env::current_exe().map_err(|error| error.to_string())
}

fn run_worker(
    models: &Path,
    pcm: Vec<u8>,
    duration: f64,
    check: &impl Fn() -> Result<(), String>,
) -> Result<Rhythm, String> {
    let mut command = background_command(worker_binary()?);
    command.env("RTEN_NUM_THREADS", "2").arg(WORKER).arg(models);
    let (output, truncated) = export_process::run_with_optional_input(
        &mut command,
        "Beat This!",
        Some(Duration::from_secs(120)),
        check,
        |stdout| export_process::drain_bounded(stdout, 512 * 1024),
        Some(move |mut input: ChildStdin, _: &AtomicBool| {
            input.write_all(&pcm).map_err(|error| error.to_string())
        }),
    )
    .map_err(|error| {
        if let Err(cancelled) = check() {
            return cancelled;
        }
        if error.contains("beatThisModelInvalid") {
            return "beatThisModelInvalid".to_string();
        }
        error
    })?;
    if truncated {
        return Err("beatThisVerificationFailed".into());
    }
    parse_rhythm(&output, duration)
}

// Dispatch before Tauri initializes. All worker invocations exit here, even malformed ones.
pub(crate) fn worker_exit_code() -> Option<i32> {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new(WORKER)) {
        return None;
    }
    let models = args.next().map(PathBuf::from);
    let Some(models) = models.filter(|dir| dir.is_absolute() && args.next().is_none()) else {
        return Some(2);
    };
    match infer(&models) {
        Ok(result) => Some(i32::from(
            serde_json::to_writer(std::io::stdout().lock(), &result).is_err(),
        )),
        Err(error) => {
            eprintln!("{error}");
            Some(1)
        }
    }
}

fn infer(models: &Path) -> Result<WorkerResult, String> {
    use ::beat_this::{BeatThis, RtenRuntime};
    let mut pcm = Vec::new();
    std::io::stdin()
        .lock()
        .take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut pcm)
        .map_err(|e| e.to_string())?;
    if pcm.len() > MAX_BYTES || pcm.is_empty() || pcm.len() % 2 != 0 {
        return Err("beatThisInvalidAudio".into());
    }
    for (name, bytes, hash) in MODELS {
        pack_download::verify(&models.join(name), bytes, hash, &|| Ok(()))
            .map_err(|_| "beatThisModelInvalid")?;
    }
    let mut engine = BeatThis::new(
        &RtenRuntime,
        &models.join(MODELS[1].0),
        &models.join(MODELS[0].0),
    )
    .map_err(|error| error.to_string())?;
    let samples: Vec<f32> = pcm
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| f32::from(i16::from_le_bytes(*pair)) / 32768.0)
        .collect();
    drop(pcm);
    let analysis = engine
        .analyze_audio(&samples, RATE as u32)
        .map_err(|error| error.to_string())?;
    Ok(WorkerResult {
        beats: analysis
            .beats
            .into_iter()
            .map(|time| Beat {
                time: f64::from(time),
            })
            .collect(),
        downbeats: analysis.downbeats.into_iter().map(f64::from).collect(),
    })
}

fn parse_rhythm(output: &[u8], duration: f64) -> Result<Rhythm, String> {
    let mut rhythm: WorkerResult = serde_json::from_slice(output)
        .map_err(|_| "La réponse Beat This! n’est pas au format attendu.")?;
    let mut beats: Vec<_> = rhythm.beats.into_iter().map(|beat| beat.time).collect();
    // The last spectrogram frame may sit exactly at EOF, with sub-millisecond
    // drift from f32 and the 16 kHz / 22.05 kHz decoder rounding. The timeline
    // uses a half-open interval. Drop that boundary, never clamp it into a cut.
    let valid = |times: &[f64]| {
        times
            .iter()
            .all(|&t| t.is_finite() && (0.0..=duration + 0.0002).contains(&t))
            && times.windows(2).all(|pair| pair[0] < pair[1])
    };
    if !valid(&beats) || !valid(&rhythm.downbeats) {
        return Err("Beat This! a renvoyé des repères temporels invalides.".into());
    }
    if rhythm
        .downbeats
        .iter()
        .any(|&t| beats.binary_search_by(|b| b.total_cmp(&t)).is_err())
    {
        return Err("Beat This! a renvoyé un début de mesure sans beat correspondant.".into());
    }
    beats.retain(|&t| t < duration);
    rhythm.downbeats.retain(|&t| t < duration);
    Ok(Rhythm {
        beats,
        downbeats: rhythm.downbeats,
    })
}

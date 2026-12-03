use crate::external_process::background_command;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::decode_audio_command;
use crate::export_process;

// Assets from danigb/beat-this-rs v1.1.0 (1ae768e78f1ad83b0ed3886241dc29ffde853c40).
const SMALL_HASH: &str = "a5f8d39d989f31859454ba27afe61c5317ca95e4d9373e6853e5361b8937172f";
const MEL_HASH: &str = "fdd59e65c515331308e4c8841edf99972deca646bdf6197744c2a5b7755e3de9";
const MAX_SECONDS: f64 = 15.0 * 60.0;

#[derive(Debug)]
pub(super) struct Rhythm {
    pub beats: Vec<f64>,
    pub downbeats: Vec<f64>,
}

#[derive(Deserialize)]
struct WorkerResult {
    beats: Vec<Beat>,
    downbeats: Vec<f64>,
}

#[derive(Deserialize)]
struct Beat {
    time: f64,
}

fn configured_path(variable: &str) -> Result<PathBuf, String> {
    if !cfg!(debug_assertions) {
        return Err(
            "Beat This! ne dispose pas encore d’un pack vérifié pour cette version.".into(),
        );
    }
    let path = PathBuf::from(
        std::env::var_os(variable).ok_or("Beat This! n’est pas installé localement.")?,
    );
    if !path.is_absolute() {
        return Err(format!("{variable} doit désigner un chemin absolu."));
    }
    Ok(path)
}

fn verified_model(
    path: PathBuf,
    length: u64,
    expected: &str,
    check: &impl Fn() -> Result<(), String>,
) -> Result<PathBuf, String> {
    let invalid = || format!("Modèle Beat This! absent ou invalide : {}.", path.display());
    let file = File::open(&path).map_err(|_| invalid())?;
    let metadata = file.metadata().map_err(|_| invalid())?;
    if !metadata.is_file() || metadata.len() != length {
        return Err(invalid());
    }
    let mut file = file.take(length + 1);
    let mut digest = Sha256::new();
    let mut bytes = [0; 64 * 1024];
    loop {
        check()?;
        let count = file.read(&mut bytes).map_err(|_| invalid())?;
        if count == 0 {
            break;
        }
        digest.update(&bytes[..count]);
    }
    if format!("{:x}", digest.finalize()) != expected {
        return Err(invalid());
    }
    Ok(path)
}

struct Scratch(PathBuf);

impl Scratch {
    fn create() -> std::io::Result<Self> {
        let path = std::env::temp_dir().join(format!("amv-rhythm-{}", uuid::Uuid::new_v4()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(&path)?;
        }
        #[cfg(not(unix))]
        fs::create_dir(&path)?;
        Ok(Self(path))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.0.join("input.wav"));
        let _ = fs::remove_dir(&self.0);
    }
}

pub(super) fn analyze(
    path: &Path,
    duration: f64,
    check: &impl Fn() -> Result<(), String>,
) -> Result<Rhythm, String> {
    check()?;
    if duration > MAX_SECONDS {
        return Err("L’analyse Beat This! est limitée aux médias de 15 minutes.".into());
    }
    let (worker, model, mel) = installation(check)?;
    run_worker(path, duration, check, worker, model, mel)
}

pub(super) fn installation(
    check: &impl Fn() -> Result<(), String>,
) -> Result<(PathBuf, PathBuf, PathBuf), String> {
    let worker = configured_path("AMV_BEAT_THIS_EXECUTABLE")?;
    if !worker.is_file() {
        return Err("Le programme Beat This! est introuvable.".into());
    }
    let models = configured_path("AMV_BEAT_THIS_MODELS")?;
    let model = verified_model(
        models.join("beat_this_small.onnx"),
        10_555_592,
        SMALL_HASH,
        check,
    )?;
    let mel = verified_model(
        models.join("mel_spectrogram.onnx"),
        270_742,
        MEL_HASH,
        check,
    )?;
    Ok((worker, model, mel))
}

fn run_worker(
    path: &Path,
    duration: f64,
    check: &impl Fn() -> Result<(), String>,
    worker: PathBuf,
    model: PathBuf,
    mel: PathBuf,
) -> Result<Rhythm, String> {
    let scratch =
        Scratch::create().map_err(|e| format!("Dossier temporaire inaccessible : {e}"))?;
    let input = scratch.0.join("input.wav");
    // The optional worker only gets a WAV prepared by the same restricted decoder as Rust.
    let mut ffmpeg = decode_audio_command(path, 22_050)?;
    ffmpeg
        .args(["-n", "-t", &MAX_SECONDS.to_string(), "-f", "wav"])
        .arg(&input);
    export_process::run(
        &mut ffmpeg,
        "FFmpeg (préparation Beat This!)",
        Some(Duration::from_secs(120)),
        check,
        |stdout| export_process::drain_bounded(stdout, 0).map(|_| ()),
    )?;
    let mut command = background_command(worker);
    command
        .current_dir(&scratch.0)
        .env("RTEN_NUM_THREADS", "2")
        .args(["input.wav", "--runtime", "rten", "--model"])
        .arg(model)
        .arg("--mel-model")
        .arg(mel);
    let (output, truncated) = export_process::run(
        &mut command,
        "Beat This!",
        Some(Duration::from_secs(120)),
        check,
        |stdout| export_process::drain_bounded(stdout, 512 * 1024),
    )?;
    if truncated {
        return Err("La réponse de Beat This! dépasse la taille autorisée.".into());
    }
    parse_rhythm(&output, duration)
}

fn parse_rhythm(output: &[u8], duration: f64) -> Result<Rhythm, String> {
    let rhythm: WorkerResult = serde_json::from_slice(output)
        .map_err(|_| "La réponse Beat This! n’est pas au format attendu.")?;
    let beats: Vec<_> = rhythm.beats.into_iter().map(|beat| beat.time).collect();
    let valid = |times: &[f64]| {
        times
            .iter()
            .all(|&t| t.is_finite() && (0.0..duration).contains(&t))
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
    Ok(Rhythm {
        beats,
        downbeats: rhythm.downbeats,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn beat_this_result_requires_ordered_source_relative_times() {
        let valid = br#"{"beats":[{"time":0.5},{"time":1.0}],"downbeats":[0.5]}"#;
        assert_eq!(parse_rhythm(valid, 2.0).unwrap().beats, [0.5, 1.0]);
        assert!(parse_rhythm(valid, 1.0).is_err());
        let invalid = br#"{"beats":[{"time":0.6},{"time":0.5}],"downbeats":[0.5]}"#;
        assert!(parse_rhythm(invalid, 2.0).is_err());
        let invalid = br#"{"beats":[{"time":0.5}],"downbeats":[0.6]}"#;
        assert!(parse_rhythm(invalid, 2.0).is_err());
    }

    #[test]
    fn beat_this_rejects_modified_model() {
        let path = Scratch::create().unwrap();
        let model = path.0.join("input.wav");
        fs::write(&model, b"abc").unwrap();
        let hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assert!(verified_model(model.clone(), 3, hash, &|| Ok(())).is_ok());
        fs::write(&model, b"abd").unwrap();
        assert!(verified_model(model, 3, hash, &|| Ok(())).is_err());
    }
}

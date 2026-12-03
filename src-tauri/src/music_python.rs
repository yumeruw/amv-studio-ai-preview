use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

use serde::Deserialize;

use super::{Intensity, MusicAnalysis, MusicSection, Onset, RhythmEngine, decode_audio_command};
use crate::export_process::{drain_bounded, run};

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
    let runtime = root.join("music-python").join("venv");
    let python = runtime.join(if cfg!(windows) {
        "Scripts/python.exe"
    } else {
        "bin/python"
    });
    if !python.is_file() {
        return Err("Le pack local Librosa est absent. Installez le pack Python d’AMV ou choisissez le moteur Rust dans le Studio.".into());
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
    let mut ffmpeg = decode_audio_command(source, 22_050);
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
    let mut worker = Command::new(python);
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
    let result: Output =
        serde_json::from_slice(&bytes).map_err(|e| format!("Résultats Librosa invalides : {e}"))?;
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

#[cfg(test)]
mod tests {
    #[test]
    #[ignore = "pack Librosa installé et média local via AMV_MUSIC_PYTHON_TEST_ROOT / AMV_MUSIC_TEST_FILE"]
    fn analyzes_real_music_through_the_rust_bridge() {
        let root = std::env::var_os("AMV_MUSIC_PYTHON_TEST_ROOT").unwrap();
        let media = std::env::var_os("AMV_MUSIC_TEST_FILE").unwrap();
        let result = super::analyze(
            std::path::Path::new(&media),
            std::path::Path::new(&root),
            &|| Ok(()),
            &|stage| eprintln!("{stage}"),
        )
        .unwrap();
        assert_eq!(result.rhythm_engine, super::RhythmEngine::Librosa);
        assert!(!result.waveform.is_empty());
        eprintln!(
            "Durée {:.6}s | BPM {:?} | {} beats | {} mesures | {} passages | {} drops",
            result.duration_seconds,
            result.bpm,
            result.beats_seconds.len(),
            result.downbeats_seconds.len(),
            result.sections.len(),
            result.drops_seconds.len()
        );
        if std::path::Path::new(&media)
            .file_name()
            .is_some_and(|name| name == "Rose_Bonbon.wav")
        {
            assert_eq!(
                (
                    result.beats_seconds.len(),
                    result.sections.len(),
                    result.drops_seconds.len()
                ),
                (531, 8, 1)
            );
        }
    }
}

//! Source-relative audio analysis. No project frame rate or timeline state is involved.
use crate::external_process::media_command;
use std::io::{self, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::Manager;

#[path = "music_beat_this.rs"]
mod beat_this;
#[path = "music_python.rs"]
pub(crate) mod python;

const RATE: usize = 16_000;
const HOP: usize = RATE / 100;
const MAX_HOPS: usize = 60 * 60 * 100;
const CANCELLED: &str = "Analyse musicale annulée.";

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct MusicAnalysis {
    duration_seconds: f64,
    bpm: Option<f64>,
    onsets: Vec<Onset>,
    beats_seconds: Vec<f64>,
    downbeats_seconds: Vec<f64>,
    intensity: Vec<Intensity>,
    rhythm_engine: RhythmEngine,
    fallback_reason: Option<String>,
    sections: Vec<MusicSection>,
    drops_seconds: Vec<f64>,
    waveform: Vec<f32>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct MusicSection {
    start_seconds: f64,
    end_seconds: f64,
    kind: String,
}
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum RhythmEngine {
    #[default]
    Rust,
    BeatThis,
    Librosa,
}

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
enum EngineChoice {
    #[default]
    Rust,
    Auto,
    BeatThis,
    Librosa,
}

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
enum MusicDevice {
    #[default]
    Auto,
    Cpu,
    Nvidia,
    Amd,
    Intel,
}

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
enum MusicModel {
    #[default]
    Auto,
    Small,
}

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(crate) struct MusicOptions {
    engine: EngineChoice,
    model: MusicModel,
    device: MusicDevice,
    allow_rust_fallback: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Onset {
    time_seconds: f64,
    strength: Option<f32>,
    accent: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Intensity {
    time_seconds: f64,
    rms: f32,
}

#[derive(Default)]
pub(crate) struct MusicJobs {
    active: Mutex<Option<Job>>,
    cached: Mutex<Vec<(SourceStamp, bool, MusicAnalysis)>>,
}

impl MusicJobs {
    pub(crate) fn cancel_all(&self) {
        if let Ok(active) = self.active.lock() {
            if let Some(job) = active.as_ref() {
                job.cancelled.store(true, Ordering::Relaxed);
            }
        }
    }
}

struct Job {
    window: String,
    id: uuid::Uuid,
    cancelled: std::sync::Arc<AtomicBool>,
}

#[derive(Clone, Debug, PartialEq)]
struct SourceStamp {
    path: PathBuf,
    size: u64,
    modified: SystemTime,
}

impl SourceStamp {
    fn read(path: &Path) -> Result<Self, String> {
        let meta = path.metadata().map_err(|e| e.to_string())?;
        Ok(Self {
            path: path.to_owned(),
            size: meta.len(),
            modified: meta.modified().map_err(|e| e.to_string())?,
        })
    }
}

const MUSIC_CACHE_FILE_LIMIT: u64 = 32 * 1024 * 1024;
const MUSIC_CACHE_TOTAL_LIMIT: u64 = 128 * 1024 * 1024;
const MUSIC_CACHE_ENTRY_LIMIT: usize = 32;

fn persistent_cache_path(
    root: &Path,
    stamp: &SourceStamp,
    options: MusicOptions,
) -> Result<PathBuf, String> {
    let modified = stamp
        .modified
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    hash.update(b"amv-music-analysis-v1");
    hash.update(stamp.path.as_os_str().as_encoded_bytes());
    hash.update(stamp.size.to_le_bytes());
    hash.update(modified.as_secs().to_le_bytes());
    hash.update(modified.subsec_nanos().to_le_bytes());
    hash.update(format!("{options:?}").as_bytes());
    Ok(root
        .join("music-analysis-v1")
        .join(format!("{:x}.json", hash.finalize())))
}

fn read_persistent_analysis(path: &Path) -> Option<MusicAnalysis> {
    let file = std::fs::File::open(path).ok()?;
    if file.metadata().ok()?.len() > MUSIC_CACHE_FILE_LIMIT {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MUSIC_CACHE_FILE_LIMIT + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MUSIC_CACHE_FILE_LIMIT {
        return None;
    }
    let analysis: MusicAnalysis = serde_json::from_slice(&bytes).ok()?;
    valid_analysis(&analysis).then_some(analysis)
}

fn valid_analysis(analysis: &MusicAnalysis) -> bool {
    let duration = analysis.duration_seconds;
    duration.is_finite()
        && duration > 0.0
        && duration <= 3600.0
        && analysis
            .bpm
            .is_none_or(|bpm| bpm.is_finite() && (1.0..=1000.0).contains(&bpm))
        && analysis
            .beats_seconds
            .iter()
            .all(|time| time.is_finite() && *time >= 0.0 && *time <= duration)
        && analysis.onsets.iter().all(|item| {
            item.time_seconds.is_finite()
                && item.time_seconds >= 0.0
                && item.time_seconds <= duration
                && item.strength.is_none_or(|value| value.is_finite())
        })
        && analysis
            .downbeats_seconds
            .iter()
            .all(|time| time.is_finite() && *time >= 0.0 && *time <= duration)
        && analysis
            .intensity
            .iter()
            .all(|item| item.time_seconds.is_finite() && item.rms.is_finite())
        && analysis.sections.iter().all(|item| {
            item.start_seconds.is_finite()
                && item.end_seconds.is_finite()
                && item.start_seconds >= 0.0
                && item.end_seconds >= item.start_seconds
                && item.end_seconds <= duration
        })
        && analysis
            .drops_seconds
            .iter()
            .all(|time| time.is_finite() && *time >= 0.0 && *time <= duration)
        && analysis.waveform.iter().all(|value| value.is_finite())
}

fn write_persistent_analysis(path: &Path, analysis: &MusicAnalysis) -> Result<(), String> {
    let bytes = serde_json::to_vec(analysis).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MUSIC_CACHE_FILE_LIMIT {
        return Ok(());
    }
    let dir = path.parent().ok_or("Dossier de cache musical invalide.")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let temp = dir.join(format!(".music-analysis-{}.tmp", uuid::Uuid::new_v4()));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|e| e.to_string())?;
    let written = file.write_all(&bytes).and_then(|_| file.sync_all());
    drop(file);
    if let Err(error) = written {
        let _ = std::fs::remove_file(&temp);
        return Err(error.to_string());
    }
    if let Err(error) = crate::publish_new_temp_file(&temp, path) {
        let _ = std::fs::remove_file(&temp);
        if !path.is_file() {
            return Err(format!(
                "Publication du cache musical '{}': {error}",
                path.display()
            ));
        }
    }
    prune_music_cache(dir, path);
    Ok(())
}

fn prune_music_cache(dir: &Path, keep: &Path) {
    let mut entries: Vec<_> = std::fs::read_dir(dir)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let path = entry.path();
            let meta = entry.metadata().ok()?;
            (meta.is_file() && path.extension().is_some_and(|ext| ext == "json"))
                .then(|| (path, meta.len(), meta.modified().unwrap_or(UNIX_EPOCH)))
        })
        .collect();
    entries.sort_by_key(|entry| entry.2);
    let mut total = entries.iter().map(|entry| entry.1).sum::<u64>();
    while entries.len() > MUSIC_CACHE_ENTRY_LIMIT || total > MUSIC_CACHE_TOTAL_LIMIT {
        let Some(index) = entries.iter().position(|entry| entry.0 != keep) else {
            break;
        };
        let (path, size, _) = entries.remove(index);
        if std::fs::remove_file(path).is_ok() {
            total = total.saturating_sub(size);
        }
    }
}

struct Reservation(tauri::AppHandle);

impl Drop for Reservation {
    fn drop(&mut self) {
        if let Ok(mut active) = self.0.state::<MusicJobs>().active.lock() {
            *active = None;
        }
    }
}

#[tauri::command]
pub(crate) async fn analyze_music(
    window: tauri::WebviewWindow,
    source: String,
    session_id: String,
    request_id: String,
    options: Option<MusicOptions>,
    on_progress: tauri::ipc::Channel<MusicProgress>,
) -> Result<MusicAnalysis, String> {
    let _work = crate::app_updates::AppUpdates::begin_work(window.app_handle())?;
    let id = uuid::Uuid::parse_str(&request_id).map_err(|_| "Identifiant d’analyse invalide.")?;
    let app = window.app_handle().clone();
    let cancelled = std::sync::Arc::new(AtomicBool::new(false));
    {
        let jobs = app.state::<MusicJobs>();
        let mut active = jobs.active.lock().map_err(|e| e.to_string())?;
        if active.is_some() {
            return Err("Une analyse musicale est déjà en cours.".into());
        }
        *active = Some(Job {
            window: window.label().into(),
            id,
            cancelled: cancelled.clone(),
        });
    }
    let reservation = Reservation(app.clone());
    tauri::async_runtime::spawn_blocking(move || {
        let _reservation = reservation;
        let sessions = app.state::<super::ProjectSessions>();
        let session_path = || {
            sessions
                .sessions
                .lock()
                .map(|sessions| sessions.get(&session_id).map(|s| s.path.clone()))
                .map_err(|e| e.to_string())
        };
        let check = || {
            if cancelled.load(Ordering::Relaxed) || session_path()?.is_none() {
                return Err(CANCELLED.into());
            }
            Ok(())
        };
        check()?;
        let project_path = session_path()?.ok_or(CANCELLED)?;
        let project_path = (!project_path.as_os_str().is_empty()).then_some(project_path.as_path());
        crate::require_media_reference(&app, &session_id, &source)?;
        let path = super::canonical_audio_preview_path(Path::new(&source), project_path)?;
        if !crate::media_is_authorized(&app, &path, &session_id) {
            return Err("Le média audio n’est pas autorisé pour l’aperçu.".into());
        }
        let stamp = SourceStamp::read(&path)?;
        let report = |stage| {
            let _ = on_progress.send(MusicProgress { stage });
        };
        let options = options.unwrap_or_default();
        let persistent_path =
            persistent_cache_path(&crate::test_paths::dir(&app, "cache")?, &stamp, options)?;
        if let Some(result) = read_persistent_analysis(&persistent_path) {
            check()?;
            if SourceStamp::read(&path)? != stamp {
                return Err("Le média a changé pendant l’analyse.".into());
            }
            report("complete");
            return Ok(result);
        }
        report("features");
        let librosa = matches!(options.engine, EngineChoice::Librosa);
        let jobs = app.state::<MusicJobs>();
        let mut cache = jobs.cached.lock().map_err(|e| e.to_string())?;
        let baseline = if let Some(index) = cache
            .iter()
            .position(|(key, python, _)| key == &stamp && *python == librosa)
        {
            let entry = cache.remove(index);
            let result = entry.2.clone();
            cache.push(entry);
            result
        } else {
            let baseline = if librosa {
                let root = crate::test_paths::dir(&app, "local-data")?;
                python::analyze(&path, &root, &check, &report)?
            } else {
                analyze_file(&path, &check)?
            };
            if SourceStamp::read(&path)? != stamp {
                return Err("Le média a changé pendant l’analyse.".into());
            }
            check()?;
            cache.retain(|(key, engine, _)| key.path != stamp.path || *engine != librosa);
            if cache.len() == 4 {
                cache.remove(0);
            }
            cache.push((stamp.clone(), librosa, baseline.clone()));
            baseline
        };
        drop(cache);
        let result = select_rhythm(baseline, options, &check, |duration| {
            report("beat_this");
            beat_this::analyze(&path, duration, &check)
        })?;
        if SourceStamp::read(&path)? != stamp {
            return Err("Le média a changé pendant l’analyse.".into());
        }
        check()?;
        let _ = write_persistent_analysis(&persistent_path, &result);
        report("complete");
        Ok(result)
    })
    .await
    .map_err(|e| format!("Analyse musicale interrompue : {e}"))?
}

#[derive(Clone, Serialize)]
pub(crate) struct MusicProgress {
    stage: &'static str,
}

#[tauri::command]
pub(crate) async fn check_beat_this_installation() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| beat_this::installation(&|| Ok(())).map(|_| ()))
        .await
        .map_err(|e| e.to_string())?
}

fn select_rhythm(
    mut analysis: MusicAnalysis,
    options: MusicOptions,
    check: impl Fn() -> Result<(), String>,
    neural: impl FnOnce(f64) -> Result<beat_this::Rhythm, String>,
) -> Result<MusicAnalysis, String> {
    check()?;
    let attempt = match (options.engine, options.model, options.device) {
        (_, _, MusicDevice::Nvidia | MusicDevice::Amd | MusicDevice::Intel) => {
            Err("Le moteur installé prend uniquement en charge le CPU.".into())
        }
        (EngineChoice::Rust | EngineChoice::Librosa, _, _) => return Ok(analysis),
        (_, MusicModel::Auto | MusicModel::Small, _) => neural(analysis.duration_seconds),
    };
    check()?;
    match attempt {
        Ok(rhythm) => {
            analysis.rhythm_engine = RhythmEngine::BeatThis;
            analysis.bpm = stable_bpm(&rhythm.beats);
            analysis.beats_seconds = rhythm.beats;
            analysis.downbeats_seconds = rhythm.downbeats;
        }
        Err(reason) if options.allow_rust_fallback => analysis.fallback_reason = Some(reason),
        Err(reason) => return Err(reason),
    }
    Ok(analysis)
}

fn stable_bpm(beats: &[f64]) -> Option<f64> {
    let mut intervals: Vec<_> = beats.windows(2).map(|pair| pair[1] - pair[0]).collect();
    intervals.sort_by(f64::total_cmp);
    let period = *intervals.get(intervals.len() / 2)?;
    let consistent = intervals
        .iter()
        .filter(|&&i| (i - period).abs() <= period * 0.08)
        .count();
    (intervals.len() >= 6 && (0.2..=1.5).contains(&period) && consistent * 4 >= intervals.len() * 3)
        .then(|| 60.0 / period)
}

#[tauri::command]
pub(crate) fn cancel_music_analysis(
    window: tauri::WebviewWindow,
    jobs: tauri::State<'_, MusicJobs>,
    request_id: String,
) -> Result<bool, String> {
    let id = uuid::Uuid::parse_str(&request_id).map_err(|_| "Identifiant d’analyse invalide.")?;
    let active = jobs.active.lock().map_err(|e| e.to_string())?;
    if let Some(job) = active
        .as_ref()
        .filter(|j| j.id == id && j.window == window.label())
    {
        job.cancelled.store(true, Ordering::Relaxed);
        return Ok(true);
    }
    Ok(false)
}

fn analyze_file(
    path: &Path,
    check: impl Fn() -> Result<(), String>,
) -> Result<MusicAnalysis, String> {
    check()?;
    super::validate_wave_length(path)?;
    let mut command = decode_audio_command(path, RATE)?;
    command.args(["-f", "s16le", "pipe:1"]);
    let (frames, samples) = super::export_process::run(
        &mut command,
        "FFmpeg (analyse musicale)",
        Some(Duration::from_secs(120)),
        &check,
        |stdout| read_features(BufReader::new(stdout)),
    )?;
    analyze_features(&frames, samples, check)
}

fn decode_audio_command(path: &Path, rate: usize) -> Result<Command, String> {
    let mut command = media_command("ffmpeg")?;
    command
        .args([
            "-nostdin",
            "-v",
            "error",
            "-xerror",
            "-protocol_whitelist",
            "file",
            "-format_whitelist",
            "wav,mp3,flac,aac,mov,ogg",
            "-threads",
            "1",
            "-i",
        ])
        .arg(path)
        .args([
            "-map",
            "0:a:0",
            "-vn",
            "-ac",
            "1",
            "-ar",
            &rate.to_string(),
            "-c:a",
            "pcm_s16le",
        ]);
    Ok(command)
}

#[derive(Default)]
struct Frame {
    flux: f32,
    power: f32,
    bass: f32,
}

fn read_features(mut pcm: impl Read) -> io::Result<(Vec<Frame>, usize)> {
    let mut frames = Vec::new();
    let mut samples = 0;
    let mut block = [0; HOP * 2];
    let mut filters = [0.0_f32; 3];
    let mut previous = [0.0_f32; 4];
    loop {
        let mut size = 0;
        while size < block.len() {
            let count = pcm.read(&mut block[size..])?;
            if count == 0 {
                break;
            }
            size += count;
        }
        if size == 0 {
            break;
        }
        if frames.len() == MAX_HOPS || size % 2 != 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Flux PCM incomplet ou durée supérieure à une heure.",
            ));
        }
        samples += size / 2;
        let mut energy = [0.0; 4];
        let mut power = 0.0;
        for bytes in block[..size].chunks_exact(2) {
            let x = i16::from_le_bytes([bytes[0], bytes[1]]) as f32 / 32768.0;
            power += x * x;
            for (state, alpha) in filters.iter_mut().zip([0.055, 0.26, 0.70]) {
                *state += alpha * (x - *state);
            }
            let bands = [
                filters[0],
                filters[1] - filters[0],
                filters[2] - filters[1],
                x - filters[2],
            ];
            for (energy, band) in energy.iter_mut().zip(bands) {
                *energy += band * band;
            }
        }
        let levels = energy.map(|p| (1.0 + 40.0 * (p / HOP as f32).sqrt()).ln());
        let flux = levels
            .iter()
            .zip(previous)
            .map(|(a, b)| (a - b).max(0.0))
            .sum();
        frames.push(Frame {
            flux,
            power: power / HOP as f32,
            bass: levels[0],
        });
        previous = levels;
    }
    Ok((frames, samples))
}

fn analyze_features(
    frames: &[Frame],
    sample_count: usize,
    check: impl Fn() -> Result<(), String>,
) -> Result<MusicAnalysis, String> {
    if frames.is_empty() {
        return Err("Le flux audio est vide.".into());
    }
    let duration_seconds = sample_count as f64 / RATE as f64;
    let seconds = |hop: usize| hop as f64 / 100.0;
    let mut candidates: Vec<usize> = Vec::new();
    let mut background = 0.0;
    for (i, frame) in frames.iter().enumerate() {
        if i % 100 == 0 {
            check()?;
        }
        if frame.flux > (2.6_f32 * background).max(0.12)
            && frames.get(i + 1).is_none_or(|next| next.flux <= frame.flux)
        {
            if let Some(last) = candidates.last_mut().filter(|last| i - **last < 7) {
                if frame.flux > frames[*last].flux {
                    *last = i;
                }
            } else {
                candidates.push(i);
            }
        }
        background += 0.03 * (frame.flux - background);
    }
    let mut strengths: Vec<_> = candidates.iter().map(|i| frames[*i].flux).collect();
    strengths.sort_by(f32::total_cmp);
    let scale = strengths
        .get(strengths.len() * 9 / 10)
        .copied()
        .unwrap_or(1.0);
    let onsets = candidates
        .iter()
        .map(|&i| {
            let strength = (frames[i].flux / scale).min(1.0);
            Onset {
                time_seconds: seconds(i),
                strength: Some(strength),
                accent: strength >= 0.80,
            }
        })
        .collect();
    let beat_hops = track_beats(frames, &candidates, &check)?;
    let beats_seconds: Vec<_> = beat_hops.iter().copied().map(seconds).collect();
    let bpm = stable_bpm(&beats_seconds);
    let intensity = frames
        .chunks(10)
        .enumerate()
        .map(|(i, window)| {
            let start_sample = i * 10 * HOP;
            let span = (sample_count - start_sample).min(10 * HOP);
            let sum = window.iter().map(|f| f.power).sum::<f32>() * HOP as f32;
            Intensity {
                time_seconds: (start_sample as f64 + span as f64 / 2.0) / RATE as f64,
                rms: (sum / span as f32).sqrt(),
            }
        })
        .collect();
    let downbeats_seconds = detect_downbeats(frames, &beat_hops)
        .into_iter()
        .map(seconds)
        .collect();
    Ok(MusicAnalysis {
        duration_seconds,
        bpm,
        onsets,
        beats_seconds,
        downbeats_seconds,
        intensity,
        rhythm_engine: RhythmEngine::Rust,
        fallback_reason: None,
        sections: Vec::new(),
        drops_seconds: Vec::new(),
        waveform: Vec::new(),
    })
}

// Estimate local periods by correlating sparse onset strengths within an eight-second window.
// Use observed attacks as anchors, allowing missing attacks without synthesizing a fixed grid.
fn track_beats(
    frames: &[Frame],
    onsets: &[usize],
    check: impl Fn() -> Result<(), String>,
) -> Result<Vec<usize>, String> {
    let mut beats = Vec::new();
    for start in (0..frames.len()).step_by(200) {
        check()?;
        let lo = onsets.partition_point(|&i| i < start.saturating_sub(300));
        let hi = onsets.partition_point(|&i| i < start + 500);
        let mut scores = [0.0_f32; 103];
        for (index, &a) in onsets[lo..hi].iter().enumerate() {
            for &b in &onsets[lo + index + 1..hi] {
                let lag = b - a;
                if lag > 102 {
                    break;
                }
                if lag >= 23 {
                    scores[lag] += (frames[a].flux * frames[b].flux).sqrt();
                }
            }
        }
        let score = |lag: usize| {
            scores[lag]
                + 0.55 * (scores[lag - 1] + scores[lag + 1])
                + 0.25 * (scores[lag - 2] + scores[lag + 2])
        };
        let period = (25..=100)
            .max_by(|a, b| score(*a).total_cmp(&score(*b)))
            .unwrap();
        if score(period) < 2.0 * 0.12 {
            continue;
        }
        let tolerance = (period / 8).max(4);
        let supported = |onset: usize| {
            onsets[lo..hi]
                .iter()
                .any(|&other| other.abs_diff(onset).abs_diff(period) <= tolerance)
        };
        let from = onsets.partition_point(|&i| i < start);
        let to = onsets.partition_point(|&i| i < start + 200);
        for &onset in &onsets[from..to] {
            if !supported(onset) {
                continue;
            }
            if beats
                .last()
                .is_none_or(|last| onset - last >= period - tolerance)
            {
                beats.push(onset);
            }
        }
    }
    // Suppress BPM estimates from isolated transient pairs.
    if beats.len() < 4 {
        beats.clear();
    }
    Ok(beats)
}

fn detect_downbeats(frames: &[Frame], beats: &[usize]) -> Vec<usize> {
    if beats.len() < 16 {
        return Vec::new();
    }
    let period = (beats[beats.len() - 1] - beats[0]) as f32 / (beats.len() - 1) as f32;
    if beats
        .windows(2)
        .any(|pair| (((pair[1] - pair[0]) as f32) - period).abs() > period * 0.13)
    {
        return Vec::new();
    }
    // Four-beat meter only, and only if the same bass accent wins every complete bar.
    let mut phase = None;
    for bar in beats.chunks_exact(4) {
        let mut ranked = [0, 1, 2, 3];
        let bass = |i: usize| {
            frames[bar[i]..(bar[i] + 3).min(frames.len())]
                .iter()
                .map(|f| f.bass)
                .fold(0.0, f32::max)
        };
        ranked.sort_by(|&a, &b| bass(b).total_cmp(&bass(a)));
        let best = ranked[0];
        if bass(best) < 0.18
            || bass(best) < 1.35 * bass(ranked[1])
            || phase.is_some_and(|p| p != best)
        {
            return Vec::new();
        }
        phase = Some(best);
    }
    beats
        .chunks_exact(4)
        .map(|bar| bar[phase.unwrap()])
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::external_process::media_tool_available;

    #[test]
    fn persistent_analysis_cache_round_trips_and_is_source_versioned() {
        let root = std::env::temp_dir().join(format!(
            "amvc-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..8]
        ));
        std::fs::create_dir_all(&root).unwrap();
        let source = root.join("source.wav");
        std::fs::write(&source, b"source version one").unwrap();
        let stamp = SourceStamp::read(&source).unwrap();
        let options = MusicOptions::default();
        let path = persistent_cache_path(&root, &stamp, options).unwrap();
        let result = MusicAnalysis {
            duration_seconds: 2.0,
            bpm: Some(120.0),
            onsets: Vec::new(),
            beats_seconds: vec![0.0, 0.5, 1.0, 1.5],
            downbeats_seconds: vec![0.0],
            intensity: Vec::new(),
            rhythm_engine: RhythmEngine::Rust,
            fallback_reason: None,
            sections: Vec::new(),
            drops_seconds: Vec::new(),
            waveform: vec![0.2, 0.5],
        };
        write_persistent_analysis(&path, &result).unwrap();
        assert_eq!(
            read_persistent_analysis(&path).unwrap().beats_seconds,
            result.beats_seconds
        );
        std::fs::write(&source, b"source version two, changed").unwrap();
        let changed = SourceStamp::read(&source).unwrap();
        assert_ne!(
            path,
            persistent_cache_path(&root, &changed, options).unwrap()
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn application_shutdown_marks_music_work_for_cancellation() {
        let jobs = MusicJobs::default();
        let cancelled = std::sync::Arc::new(AtomicBool::new(false));
        *jobs.active.lock().unwrap() = Some(Job {
            window: "main".into(),
            id: uuid::Uuid::new_v4(),
            cancelled: cancelled.clone(),
        });
        jobs.cancel_all();
        assert!(cancelled.load(Ordering::Relaxed));
    }

    fn click_track(beats: &[usize], accents: bool, hops: usize) -> Vec<u8> {
        let mut pcm = vec![0; hops * HOP * 2];
        for (beat, &hop) in beats.iter().enumerate() {
            let amplitude = if accents && beat % 4 == 0 {
                28_000.0
            } else {
                5_000.0
            };
            for sample in 0..(2 * HOP) {
                let value = (amplitude
                    * (sample as f32 * 0.035).sin()
                    * (1.0 - sample as f32 / (2 * HOP) as f32)) as i16;
                let start = 2 * (hop * HOP + sample);
                pcm[start..start + 2].copy_from_slice(&value.to_le_bytes());
            }
        }
        pcm
    }

    fn evaluate_times(actual: &[f64], expected: &[usize]) {
        let mut reference = expected.iter().map(|&hop| hop as f64 / 100.0).peekable();
        let mut matched = 0;
        let mut max_error = 0.0_f64;
        for &time in actual {
            while reference.peek().is_some_and(|&t| t < time - 0.0200001) {
                reference.next();
            }
            if let Some(target) = reference.next_if(|&t| t <= time + 0.0200001) {
                matched += 1;
                max_error = max_error.max((time - target).abs());
            }
        }
        println!(
            "{} / {} / {} (matched / reference / predicted), max error {:.1} ms",
            matched,
            expected.len(),
            actual.len(),
            max_error * 1000.0
        );
        assert!(
            matched * 100 >= expected.len() * 90 && matched * 100 >= actual.len() * 90,
            "{matched} matches for {} expected and {} predicted: {actual:?}",
            expected.len(),
            actual.len()
        );
    }

    fn evaluate_pcm(pcm: &[u8]) -> MusicAnalysis {
        let (frames, samples) = read_features(pcm).unwrap();
        analyze_features(&frames, samples, || Ok(())).unwrap()
    }

    #[test]
    fn music_analysis_constant_and_fast_tempo_with_precise_attacks() {
        for period in [50, 30] {
            let beats: Vec<_> = (0..32).map(|i| 20 + i * period).collect();
            let result = evaluate_pcm(&click_track(&beats, true, beats[31] + 20));
            assert!((result.bpm.unwrap() - 6000.0 / period as f64).abs() < 2.0);
            evaluate_times(&result.beats_seconds, &beats);
            evaluate_times(
                &result
                    .onsets
                    .iter()
                    .map(|o| o.time_seconds)
                    .collect::<Vec<_>>(),
                &beats,
            );
            let downbeats: Vec<_> = beats.iter().step_by(4).copied().collect();
            evaluate_times(&result.downbeats_seconds, &downbeats);
            assert!(result.onsets[0].accent);
            assert!(result.intensity[2].rms > result.intensity[0].rms);
        }
    }

    #[test]
    fn music_analysis_follows_a_tempo_change_and_abstains_on_meter() {
        let beats: Vec<_> = (0..24)
            .map(|i| 25 + i * 50)
            .chain((0..32).map(|i| 1225 + i * 34))
            .collect();
        let result = evaluate_pcm(&click_track(&beats, false, beats[55] + 20));
        evaluate_times(&result.beats_seconds, &beats);
        assert!(result.downbeats_seconds.is_empty());
        let tail = &result.beats_seconds[result.beats_seconds.len() - 12..];
        assert!(
            tail.windows(2)
                .all(|pair| (pair[1] - pair[0] - 0.34).abs() <= 0.02)
        );
    }

    #[test]
    fn music_analysis_silence_and_cancel() {
        let (features, samples) = read_features(&vec![0; HOP * 2 * 300][..]).unwrap();
        let result = analyze_features(&features, samples, || Ok(())).unwrap();
        assert_eq!(result.bpm, None);
        assert_eq!(result.duration_seconds, 3.0);
        assert!(result.onsets.is_empty() && result.downbeats_seconds.is_empty());
        assert_eq!(
            analyze_features(&features, samples, || Err(CANCELLED.into())).unwrap_err(),
            CANCELLED
        );
    }

    #[test]
    fn music_analysis_attacks_between_analysis_hops() {
        let beats: Vec<_> = (0..24).map(|i| 20 + i * 47).collect();
        let offset_samples = 111;
        let mut pcm = vec![0; offset_samples * 2];
        pcm.extend(click_track(&beats, false, 1150));
        let result = evaluate_pcm(&pcm);
        assert_eq!(result.beats_seconds.len(), beats.len());
        let max_error = result
            .beats_seconds
            .iter()
            .zip(beats)
            .map(|(estimated, hop)| {
                let actual = (hop * HOP + offset_samples) as f64 / RATE as f64;
                (actual - estimated).abs()
            })
            .fold(0.0, f64::max);
        println!(
            "Décalage maximal hors grille : {:.2} ms",
            max_error * 1000.0
        );
        assert!(max_error <= 0.015);
    }

    #[test]
    fn music_analysis_ffmpeg_wav() {
        if !media_tool_available("ffmpeg") {
            eprintln!("FFmpeg absent, essai WAV ignoré.");
            return;
        }
        let path = std::env::temp_dir().join(format!("amv-beats-{}.wav", uuid::Uuid::new_v4()));
        let beats: Vec<_> = (0..24).map(|i| 20 + i * 50).collect();
        let pcm = click_track(&beats, true, 1200);
        let len = pcm.len() as u32;
        let mut wav = Vec::new();
        wav.extend(b"RIFF");
        wav.extend((36 + len).to_le_bytes());
        wav.extend(b"WAVEfmt ");
        wav.extend(16_u32.to_le_bytes());
        wav.extend(1_u16.to_le_bytes());
        wav.extend(1_u16.to_le_bytes());
        wav.extend((RATE as u32).to_le_bytes());
        wav.extend((RATE as u32 * 2).to_le_bytes());
        wav.extend(2_u16.to_le_bytes());
        wav.extend(16_u16.to_le_bytes());
        wav.extend(b"data");
        wav.extend(len.to_le_bytes());
        wav.extend(pcm);
        std::fs::write(&path, &wav).unwrap();
        assert_eq!(
            analyze_file(&path, || Err(CANCELLED.into())).unwrap_err(),
            CANCELLED
        );
        let result = analyze_file(&path, || Ok(()));
        // The beginning still decodes, but analysis must reject an incomplete PCM packet.
        wav.pop();
        std::fs::write(&path, &wav).unwrap();
        let truncated = analyze_file(&path, || Ok(())).unwrap_err();
        let import_error =
            crate::create_media_reference(path.to_string_lossy().into_owned()).unwrap_err();
        std::fs::remove_file(&path).unwrap();
        let result = result.unwrap();
        assert_eq!(result.duration_seconds, 12.0);
        evaluate_times(&result.beats_seconds, &beats);
        assert!(truncated.contains("WAV est incomplet"));
        assert_eq!(import_error, truncated);
    }

    #[test]
    fn music_analysis_engine_selection_reports_fallback_and_respects_cancellation() {
        let baseline = evaluate_pcm(&vec![0; HOP * 2 * 100]);
        let options = MusicOptions {
            engine: EngineChoice::BeatThis,
            ..Default::default()
        };
        let unavailable = |_| Err("Moteur absent.".into());
        assert!(select_rhythm(baseline.clone(), options, || Ok(()), unavailable).is_err());
        let fallback = MusicOptions {
            allow_rust_fallback: true,
            ..options
        };
        let result = select_rhythm(baseline.clone(), fallback, || Ok(()), unavailable).unwrap();
        assert_eq!(result.rhythm_engine, RhythmEngine::Rust);
        assert_eq!(result.fallback_reason.as_deref(), Some("Moteur absent."));
        let cancelled = std::cell::Cell::new(false);
        let result = select_rhythm(
            baseline.clone(),
            fallback,
            || {
                if cancelled.get() {
                    Err(CANCELLED.into())
                } else {
                    Ok(())
                }
            },
            |_| {
                cancelled.set(true);
                Err("Processus interrompu".into())
            },
        );
        assert_eq!(result.unwrap_err(), CANCELLED);
        let automatic = MusicOptions {
            engine: EngineChoice::Auto,
            ..Default::default()
        };
        let result = select_rhythm(
            baseline.clone(),
            automatic,
            || Ok(()),
            |_| {
                Ok(beat_this::Rhythm {
                    beats: vec![0.4, 0.8],
                    downbeats: vec![0.4],
                })
            },
        )
        .unwrap();
        assert_eq!(result.rhythm_engine, RhythmEngine::BeatThis);
        assert_eq!(result.bpm, None);
        assert_eq!(result.intensity.len(), baseline.intensity.len());
    }

    #[test]
    #[ignore = "mesure facultative sur un morceau local autorisé, via AMV_MUSIC_TEST_FILE"]
    fn music_analysis_real_recording() {
        let path = PathBuf::from(std::env::var_os("AMV_MUSIC_TEST_FILE").unwrap());
        let started = std::time::Instant::now();
        let result = analyze_file(&path, || Ok(())).unwrap();
        println!(
            "{} s | {:?} | BPM {:?}, {} beats, {} onsets, {} downbeats",
            result.duration_seconds,
            started.elapsed(),
            result.bpm,
            result.beats_seconds.len(),
            result.onsets.len(),
            result.downbeats_seconds.len()
        );
        println!(
            "Premiers beats : {:?}",
            &result.beats_seconds[..result.beats_seconds.len().min(12)]
        );
        let reference: Option<Vec<f64>> = std::env::var_os("AMV_MUSIC_TEST_BEATS")
            .map(|path| serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap());
        if let Some(reference) = &reference {
            report_metrics(&result.beats_seconds, reference);
        }
        assert!(
            result
                .beats_seconds
                .windows(2)
                .all(|pair| pair[0] < pair[1])
        );
        assert!(
            result
                .beats_seconds
                .iter()
                .all(|&t| t >= 0.0 && t < result.duration_seconds)
        );
        if std::env::var_os("AMV_BEAT_THIS_EXECUTABLE").is_some() {
            let started = std::time::Instant::now();
            let neural = select_rhythm(
                result,
                MusicOptions {
                    engine: EngineChoice::BeatThis,
                    ..Default::default()
                },
                || Ok(()),
                |duration| beat_this::analyze(&path, duration, &|| Ok(())),
            )
            .unwrap();
            println!(
                "Beat This! + préparation WAV : {:?} | BPM {:?}, {} beats, {} downbeats",
                started.elapsed(),
                neural.bpm,
                neural.beats_seconds.len(),
                neural.downbeats_seconds.len()
            );
            if let Some(reference) = &reference {
                report_metrics(&neural.beats_seconds, reference);
            }
            assert_eq!(neural.rhythm_engine, RhythmEngine::BeatThis);
        }
    }

    fn report_metrics(prediction: &[f64], reference: &[f64]) {
        let (mut p, mut r) = (0, 0);
        let mut errors = Vec::new();
        while p < prediction.len() && r < reference.len() {
            let delta = prediction[p] - reference[r];
            if delta < -0.07 {
                p += 1;
            } else if delta > 0.07 {
                r += 1;
            } else {
                errors.push(delta.abs());
                p += 1;
                r += 1;
            }
        }
        let hits = errors.len();
        let mae = (!errors.is_empty()).then(|| errors.iter().sum::<f64>() * 1000.0 / hits as f64);
        println!(
            "±70 ms : {hits} corrects, {} faux positifs, {} omissions, erreur moyenne {mae:?} ms",
            prediction.len() - hits,
            reference.len() - hits
        );
    }
}

use crate::external_process::media_command;
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, Command};
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;
use tauri::{Emitter, Manager};
use uuid::Uuid;

use super::{
    FrameTime, MediaReference, MediaType, ProjectDocument, TimelineClip, TimelineTrack,
    canonical_existing_project_path, canonical_local_media_path, export_process,
    project_frame_rate, resolve_media_path, validate_document,
};

#[path = "timeline_exchange/mod.rs"]
pub(crate) mod exchange;

const EXPORT_CANCELLED: &str = "EXPORT_CANCELLED";
const PROBE_OUTPUT_LIMIT: usize = 1024 * 1024;

#[path = "timeline_export_batch.rs"]
mod batches;
#[path = "proxy_cache.rs"]
mod proxy_cache;

#[repr(u8)]
enum ExportPhase {
    Active,
    Cancelled,
    Publishing,
}

#[derive(Default)]
struct ExportControl(AtomicU8);

impl ExportControl {
    fn cancel(&self) -> bool {
        self.0.compare_exchange(
            ExportPhase::Active as u8,
            ExportPhase::Cancelled as u8,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) != Err(ExportPhase::Publishing as u8)
    }

    fn check(&self) -> Result<(), String> {
        if self.0.load(Ordering::Acquire) == ExportPhase::Cancelled as u8 {
            return Err(EXPORT_CANCELLED.into());
        }
        Ok(())
    }

    fn publish(&self, temp: &Path, output: &Path) -> Result<(), String> {
        self.begin_publication()?;
        super::publish_new_temp_file(temp, output).map_err(|error| {
            format!("Impossible de publier le MP4 sans écraser un fichier existant : {error}")
        })
    }

    fn begin_publication(&self) -> Result<(), String> {
        // Once committed to publication, cancellation may not delete the result.
        self.0
            .compare_exchange(
                ExportPhase::Active as u8,
                ExportPhase::Publishing as u8,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .map(|_| ())
            .map_err(|_| EXPORT_CANCELLED.to_string())
    }
}

struct ExportJob {
    owner: String,
    request_id: String,
    claimed: bool,
    control: Arc<ExportControl>,
}

#[derive(Default)]
pub struct ExportJobs {
    active: Mutex<Option<ExportJob>>,
    finished: Condvar,
}

impl ExportJobs {
    fn prepare(&self, owner: &str, request_id: &str) -> Result<(), String> {
        let mut active = self.active.lock().unwrap();
        if active.is_some() {
            return Err("Un export est déjà en cours.".into());
        }
        *active = Some(ExportJob {
            owner: owner.into(),
            request_id: request_id.into(),
            claimed: false,
            control: Arc::new(ExportControl::default()),
        });
        Ok(())
    }

    fn claim(&self, owner: &str, request_id: &str) -> Result<Arc<ExportControl>, String> {
        let mut active = self.active.lock().unwrap();
        let job = active
            .as_mut()
            .filter(|job| job.owner == owner && job.request_id == request_id && !job.claimed)
            .ok_or_else(|| "La demande d’export n’est plus disponible.".to_string())?;
        job.claimed = true;
        Ok(job.control.clone())
    }

    fn cancel_request(&self, owner: &str, request_id: &str, abandon: bool) -> bool {
        let mut active = self.active.lock().unwrap();
        let Some(job) = active
            .as_ref()
            .filter(|job| job.owner == owner && job.request_id == request_id)
        else {
            return false;
        };
        let accepted = job.control.cancel();
        if abandon && !job.claimed {
            *active = None;
            self.finished.notify_all();
        }
        accepted
    }

    pub fn cancel_owner(&self, owner: &str) {
        let mut active = self.active.lock().unwrap();
        if let Some(job) = active.as_ref().filter(|job| job.owner == owner) {
            job.control.cancel();
            if !job.claimed {
                *active = None;
                self.finished.notify_all();
            }
        }
    }

    pub fn shutdown(&self) {
        let active = self.active.lock().unwrap();
        if let Some(job) = active.as_ref() {
            job.control.cancel();
            if job.claimed {
                let _wait =
                    self.finished
                        .wait_timeout_while(active, Duration::from_secs(3), |job| job.is_some());
            }
        }
    }
}

struct ExportReservation(tauri::AppHandle);

type ProxyJob = (String, String, Arc<ExportControl>);

#[derive(Default)]
pub struct ProxyJobs {
    jobs: Mutex<HashMap<String, ProxyJob>>,
    busy: Mutex<bool>,
    available: Condvar,
}

impl ProxyJobs {
    fn wake_waiters(&self) {
        let _guard = self.busy.lock().ok();
        self.available.notify_all();
    }
    pub fn cancel_all(&self) {
        if let Ok(jobs) = self.jobs.lock() {
            for (_, _, control) in jobs.values() {
                control.cancel();
            }
        }
        self.wake_waiters();
    }
    pub fn cancel_session(&self, session_id: &str) {
        if let Ok(jobs) = self.jobs.lock() {
            for (session, _, control) in jobs.values() {
                if session == session_id {
                    control.cancel();
                }
            }
        }
        self.wake_waiters();
    }

    pub fn cancel_owner(&self, owner: &str) {
        if let Ok(jobs) = self.jobs.lock() {
            for (_, job_owner, control) in jobs.values() {
                if job_owner == owner {
                    control.cancel();
                }
            }
        }
        self.wake_waiters();
    }
}

struct ProxyReservation {
    app: tauri::AppHandle,
    request_id: String,
    acquired: bool,
}
impl Drop for ProxyReservation {
    fn drop(&mut self) {
        let jobs = self.app.state::<ProxyJobs>();
        if let Ok(mut active) = jobs.jobs.lock() {
            active.remove(&self.request_id);
        }
        if self.acquired
            && let Ok(mut busy) = jobs.busy.lock()
        {
            *busy = false;
        }
        jobs.available.notify_all();
    }
}

#[tauri::command]
pub fn cancel_proxy_video(
    window: tauri::WebviewWindow,
    request_id: String,
    jobs: tauri::State<'_, ProxyJobs>,
) -> bool {
    let Ok(active) = jobs.jobs.lock() else {
        return false;
    };
    let accepted = active
        .get(&request_id)
        .filter(|(_, owner, _)| owner == window.label())
        .is_some_and(|(_, _, control)| control.cancel());
    drop(active);
    jobs.wake_waiters();
    accepted
}

impl Drop for ExportReservation {
    fn drop(&mut self) {
        let jobs = self.0.state::<ExportJobs>();
        *jobs.active.lock().unwrap() = None;
        jobs.finished.notify_all();
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportProgress {
    request_id: String,
    progress: f64,
    stage: ExportStage,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum ExportStage {
    CheckingSources,
    MixingAudio,
    Encoding,
    Verifying,
    Complete,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub output_path: String,
    pub width: u32,
    pub height: u32,
    pub fps_numerator: u32,
    pub fps_denominator: u32,
    pub duration_seconds: f64,
    pub encoder_used: String,
    pub fallback_reason: Option<String>,
}

#[derive(Clone, Copy)]
enum ExportInputKind {
    Video {
        video_stream: u32,
        audio_stream: Option<u32>,
        is_av1: bool,
    },
    Audio {
        stream: u32,
    },
    Image {
        literal_image2: bool,
    },
}

#[derive(Clone)]
struct ExportInput {
    path: PathBuf,
    kind: ExportInputKind,
    source_in: f64,
}

#[derive(Clone, Copy)]
struct ExportClip {
    input_index: usize,
    kind: ExportInputKind,
    start: f64,
    duration: f64,
    playback_rate: f64,
    transform: Option<crate::ClipTransform>,
    audio_enabled: bool,
    audio_gain_db: f64,
}

struct ExportPlan {
    inputs: Vec<ExportInput>,
    clips: Vec<ExportClip>,
    width: u32,
    height: u32,
    fps_numerator: u32,
    fps_denominator: u32,
    duration: f64,
    video: Option<VideoEncoding>,
    audio: Option<AudioEncoding>,
}

#[derive(Clone, Copy)]
struct AudioEncoding {
    bitrate_kbps: u32,
    sample_rate: u32,
}

impl Default for AudioEncoding {
    fn default() -> Self {
        Self {
            bitrate_kbps: 192,
            sample_rate: 48_000,
        }
    }
}

#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportOutputOptions {
    frame_rate: Option<String>,
    audio_enabled: Option<bool>,
    audio_bitrate_kbps: Option<u32>,
    audio_sample_rate: Option<u32>,
    #[serde(default)]
    stop_at_last_picture: bool,
}

impl ExportOutputOptions {
    fn frame_rate(&self, project_fps: f64) -> Result<(u32, u32), String> {
        match self.frame_rate.as_deref() {
            None => project_frame_rate(project_fps),
            Some("24000/1001") => Some((24_000, 1_001)),
            Some("30000/1001") => Some((30_000, 1_001)),
            Some("60000/1001") => Some((60_000, 1_001)),
            Some(rate @ ("24" | "25" | "30" | "50" | "60" | "120")) => {
                rate.parse().ok().map(|fps| (fps, 1))
            }
            _ => None,
        }
        .ok_or_else(|| "La cadence de sortie n’est pas prise en charge.".into())
    }

    fn audio(&self) -> Result<Option<AudioEncoding>, String> {
        if self.audio_enabled == Some(false) {
            return Ok(None);
        }
        let defaults = AudioEncoding::default();
        let bitrate_kbps = self.audio_bitrate_kbps.unwrap_or(defaults.bitrate_kbps);
        let sample_rate = self.audio_sample_rate.unwrap_or(defaults.sample_rate);
        if !matches!(bitrate_kbps, 96 | 128 | 160 | 192 | 256 | 320)
            || !matches!(sample_rate, 44_100 | 48_000)
        {
            return Err("Les réglages AAC ne sont pas pris en charge.".into());
        }
        Ok(Some(AudioEncoding {
            bitrate_kbps,
            sample_rate,
        }))
    }
}

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VideoQuality {
    Low,
    Standard,
    High,
    Maximum,
}

#[derive(Clone, Copy)]
struct VideoEncoding {
    quality: VideoQuality,
    bitrate: u64,
    automatic: bool,
}

impl VideoEncoding {
    fn resolve(
        quality: VideoQuality,
        mbps: Option<f64>,
        plan: &ExportPlan,
    ) -> Result<Self, String> {
        let fps = f64::from(plan.fps_numerator) / f64::from(plan.fps_denominator);
        let bits_per_pixel = match quality {
            VideoQuality::Low => 0.07,
            VideoQuality::Standard => 0.12,
            VideoQuality::High => 0.18,
            VideoQuality::Maximum => 0.26,
        };
        let bitrate = match mbps {
            Some(value) if (0.1..=300.0).contains(&value) => value * 1_000_000.0,
            Some(_) => {
                return Err("Le débit vidéo doit être compris entre 0,1 et 300 Mbit/s.".into());
            }
            None => (f64::from(plan.width) * f64::from(plan.height) * fps * bits_per_pixel)
                .clamp(500_000.0, 300_000_000.0),
        };
        Ok(Self {
            quality,
            bitrate: bitrate.round() as u64,
            automatic: mbps.is_none(),
        })
    }
}

impl ExportPlan {
    fn filter_graph(&self, encoder: H264Encoder) -> String {
        build_filter_graph(
            &self.clips,
            (self.width, self.height),
            self.fps_numerator,
            self.fps_denominator,
            self.duration,
            self.audio.is_some(),
            encoder,
        )
    }

    fn frame_at(&self, time: f64) -> u64 {
        first_frame_at(time, self.fps_numerator, self.fps_denominator)
    }

    fn frame_count(&self) -> u64 {
        self.frame_at(self.duration).max(1)
    }

    fn has_av1_video(&self) -> bool {
        self.inputs
            .iter()
            .any(|input| matches!(input.kind, ExportInputKind::Video { is_av1: true, .. }))
    }
}

struct TemporaryExport(PathBuf);

impl TemporaryExport {
    fn create(parent: &Path) -> Result<Self, String> {
        let path = parent.join(format!(".amv-export-{}", Uuid::new_v4()));
        let builder = fs::DirBuilder::new();
        #[cfg(unix)]
        let builder = {
            use std::os::unix::fs::DirBuilderExt;
            let mut builder = builder;
            builder.mode(0o700);
            builder
        };
        builder.create(&path).map_err(|error| {
            format!("Impossible de créer le dossier temporaire de l’export : {error}")
        })?;
        Ok(Self(path))
    }

    fn mp4(&self) -> PathBuf {
        self.0.join("render.mp4")
    }
}

fn write_export_graph(path: &Path, graph: &str) -> Result<(), String> {
    let write = || {
        match fs::remove_file(path) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
            _ => {}
        }
        OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(path)?
            .write_all(graph.as_bytes())
    };
    write().map_err(|error| format!("Impossible d’écrire le graphe temporaire d’export : {error}"))
}

impl Drop for TemporaryExport {
    fn drop(&mut self) {
        for result in [
            fs::remove_file(self.mp4()),
            fs::remove_file(self.0.join("filters.ffgraph")),
            fs::remove_file(self.0.join("video.ffgraph")),
            fs::remove_file(self.0.join("audio.ffgraph")),
            fs::remove_file(self.0.join("audio.f32le")),
            fs::remove_file(self.0.join("proxy.json")),
            fs::remove_dir(&self.0),
        ] {
            if let Err(error) = result
                && error.kind() != io::ErrorKind::NotFound
            {
                eprintln!("Impossible de nettoyer un temporaire d’export : {error}");
            }
        }
    }
}

fn frame_seconds(time: &FrameTime, field: &str) -> Result<f64, String> {
    super::validate_frame_time(time, field)
}

fn output_dimensions(resolution: &str) -> Result<(u32, u32), String> {
    crate::project_dimensions(resolution)
        .ok_or_else(|| "La résolution du projet n’est pas prise en charge pour l’export.".into())
}

fn seconds(value: f64) -> String {
    format!("{value:.12}")
}

fn proxy_timing(path: &Path, control: &ExportControl) -> Result<Value, String> {
    let mut command = media_command("ffprobe")?;
    command.args(["-v", "error", "-show_streams", "-show_format", "-show_entries", "stream=codec_type,width,height,start_time,duration:stream_side_data=rotation:format=start_time,duration", "-of", "json"])
        .args(export_process::LOCAL_MEDIA_INPUT).arg(path);
    probe_json(command, control)
}

fn compare_proxy_frame_times(
    source: &Path,
    proxy: &Path,
    astart: f64,
    bstart: f64,
    control: &ExportControl,
) -> Result<(), String> {
    struct TimesFile(PathBuf);
    impl Drop for TimesFile {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
        }
    }
    let file_path = proxy
        .parent()
        .ok_or("Dossier temporaire absent.")?
        .join(format!(".amv-times-{}", Uuid::new_v4()));
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&file_path)
        .map_err(|e| format!("Fichier temporaire inaccessible : {e}"))?;
    let temporary = TimesFile(file_path);
    let command_for = |path: &Path| -> Result<Command, String> {
        let mut command = media_command("ffprobe")?;
        command
            .args([
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_frames",
                "-show_entries",
                "frame=best_effort_timestamp_time:frame_side_data=",
                "-of",
                "csv=p=0",
            ])
            .args(export_process::LOCAL_MEDIA_INPUT)
            .arg(path);
        Ok(command)
    };
    export_process::run(
        &mut command_for(source)?,
        "FFprobe",
        None,
        || control.check(),
        move |mut stdout| {
            let mut output = file;
            io::copy(&mut stdout, &mut output).map(|_| ())
        },
    )?;
    let input = fs::File::open(&temporary.0)
        .map_err(|e| format!("Lecture des timestamps impossible : {e}"))?;
    export_process::run(
        &mut command_for(proxy)?,
        "FFprobe",
        None,
        || control.check(),
        move |stdout| {
            fn next_time(reader: &mut impl BufRead) -> io::Result<Option<f64>> {
                loop {
                    let mut bytes = Vec::new();
                    let n = reader.take(256).read_until(b'\n', &mut bytes)?;
                    if n == 0 {
                        return Ok(None);
                    }
                    if n == 256 && bytes.last() != Some(&b'\n') {
                        return Err(io::Error::other("Ligne timestamp trop longue"));
                    }
                    let line = std::str::from_utf8(&bytes)
                        .map_err(io::Error::other)?
                        .trim();
                    if line.is_empty() {
                        continue;
                    }
                    let n = line
                        .split(',')
                        .next()
                        .unwrap_or("")
                        .parse::<f64>()
                        .map_err(|_| io::Error::other(format!("Timestamp invalide : {line}")))?;
                    if !n.is_finite() {
                        return Err(io::Error::other("Timestamp invalide"));
                    }
                    return Ok(Some(n));
                }
            }
            let mut a = BufReader::new(input);
            let mut b = BufReader::new(stdout);
            let mut count = 0usize;
            loop {
                match (next_time(&mut a)?, next_time(&mut b)?) {
                    (Some(x), Some(y)) if ((x - astart) - (y - bstart)).abs() <= 0.003 => {
                        count += 1
                    }
                    (None, None) if count > 0 => return Ok(()),
                    _ => {
                        return Err(io::Error::other(
                            "Nombre d'images ou timestamps vidéo différents",
                        ));
                    }
                }
            }
        },
    )?;
    Ok(())
}

fn verify_proxy_timing(source: &Path, proxy: &Path, control: &ExportControl) -> Result<(), String> {
    let a = proxy_timing(source, control)?;
    let b = proxy_timing(proxy, control)?;
    let number = |v: &Value| {
        v.as_str()
            .and_then(|s| s.parse::<f64>().ok())
            .filter(|v| v.is_finite())
    };
    let astart = number(&a["format"]["start_time"]).ok_or("Timestamp initial source absent.")?;
    let bstart = number(&b["format"]["start_time"]).ok_or("Timestamp initial proxy absent.")?;
    compare_proxy_frame_times(source, proxy, astart, bstart, control)?;
    let ad = number(&a["format"]["duration"]).ok_or("Durée source absente.")?;
    let bd = number(&b["format"]["duration"]).ok_or("Durée proxy absente.")?;
    if (ad - bd).abs() > 0.05 {
        return Err("Proxy refusé : durée différente.".into());
    }
    let streams = |v: &Value, kind: &str| {
        v["streams"]
            .as_array()
            .and_then(|s| s.iter().find(|s| s["codec_type"] == kind))
            .cloned()
    };
    match (streams(&a, "audio"), streams(&b, "audio")) {
        (Some(x), Some(y)) => {
            let xstart = number(&x["start_time"]).ok_or("Timestamp audio source absent.")? - astart;
            let ystart = number(&y["start_time"]).ok_or("Timestamp audio proxy absent.")? - bstart;
            if (xstart - ystart).abs() > 0.03 {
                return Err("Proxy refusé : décalage audio différent.".into());
            }
            let xduration = number(&x["duration"]).ok_or("Durée audio source absente.")?;
            let yduration = number(&y["duration"]).ok_or("Durée audio proxy absente.")?;
            if (xduration - yduration).abs() > 0.05 {
                return Err("Proxy refusé : durée audio différente.".into());
            }
        }
        (None, None) => {}
        _ => return Err("Proxy refusé : piste audio manquante.".into()),
    }
    let av = streams(&a, "video").ok_or("Vidéo source absente.")?;
    let bv = streams(&b, "video").ok_or("Vidéo proxy absente.")?;
    let (mut w, mut h) = (
        av["width"].as_f64().ok_or("Largeur absente.")?,
        av["height"].as_f64().ok_or("Hauteur absente.")?,
    );
    let rotation = av["side_data_list"]
        .as_array()
        .and_then(|s| s.iter().find_map(|x| x["rotation"].as_i64()))
        .unwrap_or(0);
    if rotation.rem_euclid(180) == 90 {
        std::mem::swap(&mut w, &mut h);
    }
    let (bw, bh) = (
        bv["width"].as_f64().ok_or("Largeur proxy absente.")?,
        bv["height"].as_f64().ok_or("Hauteur proxy absente.")?,
    );
    if w <= 0.0
        || h <= 0.0
        || bw <= 0.0
        || bh <= 0.0
        || (w / h - bw / bh).abs() > 0.02
        || bw > 1280.0
        || bh > 720.0
        || bw > w
        || bh > h
    {
        return Err("Proxy refusé : proportions ou dimensions incorrectes.".into());
    }
    Ok(())
}

fn proxy_video_graph(height: u16, encoder: H264Encoder) -> String {
    let width = if height == 480 { 854 } else { 1280 };
    let mut graph = format!(
        "[0:v:0]scale=w='min({width},iw)':h='min({height},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2"
    );
    encoder.finish_video_graph(&mut graph, "[proxy]");
    graph
}

fn render_video_proxy(
    source: &Path,
    parent: &Path,
    control: &ExportControl,
    height: u16,
) -> Result<TemporaryExport, String> {
    control.check()?;
    let temp = TemporaryExport::create(parent)?;
    let output = temp.mp4();
    let available = detect_h264_encoders(false)?;
    control.check()?;
    let selected = available.first();
    let encoder = match selected.map(|item| item.encoder) {
        Some("h264_nvenc") => H264Encoder::Nvenc,
        Some("h264_amf") => H264Encoder::Amf,
        Some("h264_qsv") => H264Encoder::Qsv,
        Some("h264_vaapi") => H264Encoder::Vaapi,
        _ => H264Encoder::Libx264,
    };
    let device = selected
        .and_then(|item| item.device.as_deref())
        .map(Path::new);
    let probe = super::probe_av_streams(source)?;
    let has_av1 = probe
        .video_stream()
        .and_then(|stream| stream.codec_name.as_deref())
        .is_some_and(|codec| codec.eq_ignore_ascii_case("av1"));
    let decoders = if has_av1 {
        available_av1_fallback_decoders()
    } else {
        Vec::new()
    };
    let mut first = true;
    run_bounded_fallbacks(encoder, None, &decoders, has_av1, |encoder, decoder| {
        control.check()?;
        if !first {
            match fs::remove_file(&output) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => {
                    return Err(format!(
                        "Impossible de supprimer le proxy temporaire : {error}"
                    ));
                }
            }
        }
        first = false;
        let mut command = media_command("ffmpeg")?;
        command.args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-xerror",
            "-copyts",
            "-start_at_zero",
        ]);
        if let Some(decoder) = decoder {
            command.args(["-c:v", decoder]);
        }
        command
            .args(export_process::LOCAL_MEDIA_INPUT)
            .arg("-i")
            .arg(source)
            .args([
                "-filter_complex",
                &proxy_video_graph(height, encoder),
                "-map",
                "[proxy]",
                "-map",
                "0:a:0?",
                "-fps_mode",
                "passthrough",
            ]);
        encoder.configure(&mut command, device);
        command
            .args([
                "-g",
                "60",
                "-c:a",
                "aac",
                "-b:a",
                "160k",
                "-movflags",
                "+faststart",
                "-n",
            ])
            .arg(&output);
        export_process::run(
            &mut command,
            "FFmpeg",
            None,
            || control.check(),
            |stdout| export_process::drain_bounded(stdout, 4096).map(|_| ()),
        )
    })?;
    control.check()?;
    let metadata = fs::metadata(&output).map_err(|error| format!("Proxy absent : {error}"))?;
    if metadata.len() == 0 {
        return Err("Le proxy généré est vide.".into());
    }
    let probe = super::probe_av_streams(&output)?;
    if probe.video_stream().is_none() {
        return Err("Le proxy ne contient aucune vidéo.".into());
    }
    verify_proxy_timing(source, &output, control)?;
    Ok(temp)
}

fn create_proxy_access(
    sessions: &super::ProjectSessions,
    session_id: &str,
    destination: &Path,
    directory: &Path,
    source_allowed: bool,
    allow: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<PathBuf, String> {
    if !source_allowed {
        return Err("La source vidéo n'est pas autorisée pour l'aperçu.".into());
    }
    let mut active = sessions.sessions.lock().map_err(|e| e.to_string())?;
    let session = active
        .get_mut(session_id)
        .ok_or("La session de projet est fermée.")?;
    let parent = destination.parent().ok_or("Proxy invalide.")?;
    if !session.proxies.contains(parent) || !destination.is_file() {
        return Err("Accès au proxy non autorisé.".into());
    }
    let alias = directory.join(format!("access-{}.mp4", Uuid::new_v4()));
    fs::hard_link(destination, &alias)
        .map_err(|e| format!("Impossible de créer l'accès au proxy : {e}"))?;
    if let Err(error) = allow(&alias) {
        let _ = fs::remove_file(&alias);
        return Err(error);
    }
    session.proxy_access.insert(alias.clone());
    Ok(alias)
}

#[tauri::command]
pub async fn generate_proxy_video(
    window: tauri::WebviewWindow,
    source: String,
    request_id: String,
    session_id: String,
    height: Option<u16>,
) -> Result<String, String> {
    let _work = crate::app_updates::AppUpdates::begin_work(window.app_handle())?;
    let height = height.unwrap_or(720);
    if !matches!(height, 480 | 720) {
        return Err("Invalid preview resolution".into());
    }
    let app = window.app_handle().clone();
    super::require_media_reference(&app, &session_id, &source)?;
    let canonical_source = super::canonical_video_preview_path(Path::new(&source))?;
    if !super::media_is_authorized(&app, &canonical_source, &session_id) {
        return Err("La source vidéo n'est pas autorisée pour l'aperçu.".into());
    }
    let jobs = app.state::<ProxyJobs>();
    let control = Arc::new(ExportControl::default());
    {
        let mut active = jobs.jobs.lock().map_err(|e| e.to_string())?;
        if active.contains_key(&request_id) {
            return Err("Identifiant de tâche proxy déjà utilisé.".into());
        }
        active.insert(
            request_id.clone(),
            (session_id.clone(), window.label().into(), control.clone()),
        );
    }
    let reservation = ProxyReservation {
        app: app.clone(),
        request_id,
        acquired: false,
    };
    tauri::async_runtime::spawn_blocking(move || {
        let mut reservation = reservation;
        {
            let jobs = app.state::<ProxyJobs>();
            let mut busy = jobs.busy.lock().map_err(|e| e.to_string())?;
            while *busy {
                control.check()?;
                busy = jobs.available.wait(busy).map_err(|e| e.to_string())?;
            }
            control.check()?;
            *busy = true;
            reservation.acquired = true;
        }
        let _reservation = reservation;
        let directory = crate::store_path::dir(&app, "cache")?.join("validated-video-proxies");
        fs::create_dir_all(&directory)
            .map_err(|e| format!("Impossible de créer le dossier de proxy : {e}"))?;
        let expected = fs::canonicalize(directory.parent().ok_or("Dossier de cache absent.")?)
            .map_err(|e| e.to_string())?
            .join("validated-video-proxies");
        let directory = fs::canonicalize(directory).map_err(|e| e.to_string())?;
        if directory != expected {
            return Err("Le dossier des proxies ne peut pas être redirigé.".into());
        }
        let sessions = app.state::<super::ProjectSessions>();
        let destination = proxy_cache::get_or_generate(
            &sessions,
            &session_id,
            &canonical_source,
            &directory,
            &control,
            height,
        )?;
        let alias = create_proxy_access(
            &sessions,
            &session_id,
            &destination,
            &directory,
            super::media_is_authorized(&app, &canonical_source, &session_id),
            |path| {
                // create_proxy_access holds the session lock until the alias is registered.
                super::media_server(&app)?
                    .register(&super::generated_media_path(path)?, Some(&session_id))
                    .map(|_| ())
            },
        )?;
        Ok(super::generated_media_path(&alias)?
            .to_string_lossy()
            .into_owned())
    })
    .await
    .map_err(|e| format!("Génération du proxy interrompue : {e}"))?
}

fn decoder_listing_contains(listing: &str, decoder: &str) -> bool {
    listing
        .lines()
        .any(|line| line.split_whitespace().nth(1) == Some(decoder))
}

fn select_av1_fallback_decoders(listing: &str) -> Vec<&'static str> {
    ["libdav1d", "av1_cuvid"]
        .into_iter()
        .filter(|decoder| decoder_listing_contains(listing, decoder))
        .collect()
}

fn available_decoder_listing() -> Option<String> {
    let output = media_command("ffmpeg")
        .ok()?
        .args(["-hide_banner", "-decoders"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    Some(format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    ))
}

fn available_av1_fallback_decoders() -> Vec<&'static str> {
    available_decoder_listing()
        .as_deref()
        .map(select_av1_fallback_decoders)
        .unwrap_or_default()
}

// Some FFmpeg builds ship only libaom for software AV1. A decoder listed by
// FFmpeg is not necessarily usable on this machine or for this particular file.
// Compare the same post-seek frames, including timestamps, before opting in.
fn sample_av1_decoder(
    input: &ExportInput,
    decoder: Option<&str>,
    control: &ExportControl,
) -> Result<(Duration, Vec<u8>), String> {
    let ExportInputKind::Video { video_stream, .. } = input.kind else {
        return Err("Missing AV1 stream".into());
    };
    let mut command = ffmpeg_render_command()?;
    append_ffmpeg_inputs(
        &mut command,
        std::slice::from_ref(input),
        decoder,
        "",
        false,
    );
    command.args([
        "-map",
        &format!("0:{video_stream}"),
        "-frames:v",
        "48",
        "-fps_mode",
        "passthrough",
        "-pix_fmt",
        "yuv420p",
        "-threads:v",
        "1",
        "-f",
        "framecrc",
        "pipe:1",
    ]);
    let started = std::time::Instant::now();
    let (frames, truncated) = export_process::run(
        &mut command,
        "FFmpeg",
        Some(Duration::from_secs(3)),
        || control.check(),
        |stdout| export_process::drain_bounded(stdout, 16 * 1024),
    )?;
    if truncated
        || !frames
            .split(|&byte| byte == b'\n')
            .any(|line| line.starts_with(b"0,"))
    {
        return Err("No AV1 frame checksum".into());
    }
    Ok((started.elapsed(), frames))
}

fn prefer_cuvid(
    plan: &ExportPlan,
    decoders: &[&str],
    mut sample: impl FnMut(&ExportInput, Option<&str>) -> Result<(Duration, Vec<u8>), String>,
) -> bool {
    // Keep fast dav1d installations, short edits and many simultaneous decoder
    // contexts on the standard path. Bound the work to two AV1 seeks.
    if decoders != ["av1_cuvid"] {
        return false;
    }
    let av1 = plan
        .clips
        .iter()
        .filter(|clip| matches!(clip.kind, ExportInputKind::Video { is_av1: true, .. }));
    if av1.clone().take(3).count() > 2
        || av1
            .clone()
            .map(|clip| clip.duration * clip.playback_rate)
            .sum::<f64>()
            < 30.0
    {
        return false;
    }
    for clip in av1 {
        let input = &plan.inputs[clip.input_index];
        let Ok((hardware, decoded)) = sample(input, Some("av1_cuvid")) else {
            return false;
        };
        let Ok((software, reference)) = sample(input, None) else {
            return false;
        };
        if hardware >= software || decoded != reference {
            return false;
        }
    }
    true
}

fn is_av1_decode_failure(error: &str) -> bool {
    let error = error.to_ascii_lowercase();
    [
        "failed to decode frame",
        "bitstream not supported by this decoder",
        "seq_level_idx",
        "corrupt frame detected",
        "no sequence header",
    ]
    .iter()
    .any(|marker| error.contains(marker))
}

fn is_hardware_encoder_failure(error: &str) -> bool {
    let error = error.to_ascii_lowercase();
    if is_av1_decode_failure(&error)
        || [
            "no space left",
            "permission denied",
            "input/output error",
            "invalid data",
            "export_cancelled",
        ]
        .iter()
        .any(|part| error.contains(part))
    {
        return false;
    }
    ["[h264_nvenc", "[h264_amf", "[h264_qsv", "[h264_vaapi"]
        .iter()
        .any(|part| error.contains(part))
        && [
            "initializeencoder failed",
            "failed to create hardware device",
            "error creating a mfx session",
            "no capable devices found",
            "cannot load nvcuda",
            "failed to initialise vaapi connection",
        ]
        .iter()
        .any(|part| error.contains(part))
}

#[derive(Clone, Copy, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum H264Encoder {
    Auto,
    #[default]
    Libx264,
    Nvenc,
    Amf,
    Qsv,
    Vaapi,
}

fn run_bounded_fallbacks<'a>(
    mut encoder: H264Encoder,
    mut decoder: Option<&'a str>,
    decoders: &[&'a str],
    has_av1: bool,
    mut attempt: impl FnMut(H264Encoder, Option<&str>) -> Result<(), String>,
) -> Result<(H264Encoder, Option<String>), String> {
    let mut next_decoder = 0;
    let mut reason = None;
    loop {
        match attempt(encoder, decoder) {
            Ok(()) => return Ok((encoder, reason)),
            Err(error) => {
                let lower = error.to_ascii_lowercase();
                if [
                    "export_cancelled",
                    "no space left",
                    "permission denied",
                    "input/output error",
                ]
                .iter()
                .any(|s| lower.contains(s))
                {
                    return Err(error);
                }
                if encoder != H264Encoder::Libx264 && is_hardware_encoder_failure(&error) {
                    encoder = H264Encoder::Libx264;
                    reason = Some(error);
                } else if decoder == Some("av1_cuvid")
                    && next_decoder == 0
                    && (lower.contains("cuvid")
                        || lower.contains("nvcuda")
                        || is_av1_decode_failure(&error))
                {
                    // Hardware may run out of surfaces after a successful short
                    // probe. Retry the default decoder once, never CUVID again.
                    decoder = None;
                    next_decoder = decoders.len();
                } else if has_av1 && is_av1_decode_failure(&error) {
                    while next_decoder < decoders.len() && Some(decoders[next_decoder]) == decoder {
                        next_decoder += 1;
                    }
                    if next_decoder == decoders.len() {
                        return Err(error);
                    }
                    decoder = Some(decoders[next_decoder]);
                    next_decoder += 1;
                } else {
                    return Err(error);
                }
            }
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct AvailableH264Encoder {
    encoder: &'static str,
    device: Option<String>,
}

static H264_DETECTION_CACHE: Mutex<Option<Vec<AvailableH264Encoder>>> = Mutex::new(None);

fn h264_probe(encoder: H264Encoder, device: Option<&Path>) -> bool {
    let Ok(mut command) = media_command("ffmpeg") else {
        return false;
    };
    command.args(["-hide_banner", "-loglevel", "error", "-nostdin"]);
    if let Some(path) = device {
        command.arg("-vaapi_device").arg(path);
    }
    command.args([
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=640x360:rate=30",
        "-frames:v",
        "2",
    ]);
    encoder.filter_direct_video(&mut command);
    encoder.configure(&mut command, None);
    command.args(["-f", "null", "-"]);
    export_process::run(
        &mut command,
        "FFmpeg",
        Some(Duration::from_secs(10)),
        || Ok(()),
        |stdout| export_process::drain_bounded(stdout, 1024).map(|_| ()),
    )
    .is_ok()
}

fn probe_export_dimensions(
    encoder: H264Encoder,
    device: Option<&Path>,
    plan: &ExportPlan,
    control: &ExportControl,
) -> Result<(), String> {
    let mut command = media_command("ffmpeg")?;
    let input = format!(
        "color=black:size={}x{}:rate={}/{}",
        plan.width, plan.height, plan.fps_numerator, plan.fps_denominator
    );
    command
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-f",
            "lavfi",
            "-i",
        ])
        .arg(input)
        .args(["-frames:v", "1"]);
    encoder.filter_direct_video(&mut command);
    encoder.configure_export(&mut command, device, plan.video);
    command.args(["-f", "null", "-"]);
    export_process::run(
        &mut command,
        "FFmpeg",
        Some(Duration::from_secs(30)),
        || control.check(),
        |stdout| export_process::drain_bounded(stdout, 4096).map(|_| ()),
    )
}

fn detect_h264_encoders(refresh: bool) -> Result<Vec<AvailableH264Encoder>, String> {
    let mut cache = H264_DETECTION_CACHE
        .lock()
        .map_err(|_| "Cache des encodeurs indisponible.".to_string())?;
    if !refresh && let Some(result) = cache.as_ref() {
        return Ok(result.clone());
    }
    let mut version = media_command("ffmpeg")?;
    version.arg("-version");
    export_process::run(
        &mut version,
        "FFmpeg",
        Some(Duration::from_secs(10)),
        || Ok(()),
        |stdout| export_process::drain_bounded(stdout, 4096).map(|_| ()),
    )?;
    let mut result = Vec::new();
    for (name, encoder) in [
        ("h264_nvenc", H264Encoder::Nvenc),
        ("h264_amf", H264Encoder::Amf),
        ("h264_qsv", H264Encoder::Qsv),
    ] {
        if h264_probe(encoder, None) {
            result.push(AvailableH264Encoder {
                encoder: name,
                device: None,
            });
        }
    }
    #[cfg(target_os = "linux")]
    if let Ok(entries) = fs::read_dir("/dev/dri") {
        let mut devices: Vec<_> = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.file_name()
                    .and_then(|s| s.to_str())
                    .is_some_and(|name| {
                        name.strip_prefix("renderD").is_some_and(|suffix| {
                            !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit())
                        })
                    })
            })
            .collect();
        devices.sort();
        for device in devices {
            if h264_probe(H264Encoder::Vaapi, Some(&device)) {
                result.push(AvailableH264Encoder {
                    encoder: "h264_vaapi",
                    device: Some(device.to_string_lossy().into_owned()),
                });
            }
        }
    }
    *cache = Some(result.clone());
    Ok(result)
}

#[tauri::command]
pub async fn detect_h264_hardware(
    refresh: Option<bool>,
) -> Result<Vec<AvailableH264Encoder>, String> {
    tauri::async_runtime::spawn_blocking(move || detect_h264_encoders(refresh.unwrap_or(false)))
        .await
        .map_err(|error| format!("Détection des encodeurs interrompue : {error}"))?
}

impl H264Encoder {
    const VAAPI_UPLOAD: &'static str = "format=nv12,hwupload";

    // FFmpeg rejects -vf when the mapped video already comes from -filter_complex.
    fn finish_video_graph(self, graph: &mut String, output: &str) {
        if self == Self::Vaapi {
            graph.push(',');
            graph.push_str(Self::VAAPI_UPLOAD);
        }
        graph.push_str(output);
    }

    // Only the probes and the raw video pipe used for batches map a direct input.
    fn filter_direct_video(self, command: &mut Command) {
        if self == Self::Vaapi {
            command.args(["-vf", Self::VAAPI_UPLOAD]);
        }
    }

    fn configure_export(
        self,
        command: &mut Command,
        device: Option<&Path>,
        video: Option<VideoEncoding>,
    ) {
        let Some(video) = video else {
            self.configure(command, device);
            return;
        };
        use VideoQuality::*;
        let (qp, cpu, nvenc, amf, qsv) = match video.quality {
            Low => ("28", "fast", "p2", "speed", "fast"),
            Standard => ("20", "medium", "p4", "balanced", "medium"),
            High => ("17", "slow", "p5", "quality", "slow"),
            Maximum => ("14", "slower", "p6", "quality", "slower"),
        };
        match self {
            Self::Libx264 => {
                command.args(["-c:v", "libx264", "-preset", cpu, "-pix_fmt", "yuv420p"]);
                if video.automatic {
                    command.args(["-crf", qp]);
                }
            }
            Self::Nvenc => {
                command.args([
                    "-c:v",
                    "h264_nvenc",
                    "-preset",
                    nvenc,
                    "-rc",
                    "vbr",
                    "-pix_fmt",
                    "yuv420p",
                ]);
                if video.automatic {
                    command.args(["-cq", qp, "-b:v", "0"]);
                }
            }
            Self::Amf => {
                command.args([
                    "-c:v", "h264_amf", "-quality", amf, "-rc", "vbr_peak", "-pix_fmt", "nv12",
                ]);
            }
            Self::Qsv => {
                command.args(["-c:v", "h264_qsv", "-preset", qsv, "-pix_fmt", "nv12"]);
            }
            Self::Vaapi => {
                if let Some(device) = device {
                    command.arg("-vaapi_device").arg(device);
                }
                command.args(["-c:v", "h264_vaapi", "-rc_mode", "VBR"]);
            }
            Self::Auto => unreachable!("auto must be resolved before encoding"),
        }
        let bitrate = video.bitrate;
        let quality_control = video.automatic && matches!(self, Self::Libx264 | Self::Nvenc);
        if !quality_control {
            command.arg("-b:v").arg(bitrate.to_string());
        }
        command
            .arg("-maxrate")
            .arg((bitrate * 3 / 2).to_string())
            .arg("-bufsize")
            .arg((bitrate * 3).to_string());
    }

    fn configure(self, command: &mut Command, device: Option<&Path>) {
        match self {
            Self::Libx264 => {
                command.args([
                    "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p",
                ]);
            }
            Self::Nvenc => {
                command.args([
                    "-c:v",
                    "h264_nvenc",
                    "-preset",
                    "p4",
                    "-rc",
                    "vbr",
                    "-cq",
                    "20",
                    "-b:v",
                    "0",
                    "-pix_fmt",
                    "yuv420p",
                ]);
            }
            Self::Amf => {
                command.args([
                    "-c:v", "h264_amf", "-quality", "balanced", "-rc", "cqp", "-qp_i", "20",
                    "-qp_p", "20", "-pix_fmt", "nv12",
                ]);
            }
            Self::Qsv => {
                command.args([
                    "-c:v",
                    "h264_qsv",
                    "-global_quality",
                    "20",
                    "-pix_fmt",
                    "nv12",
                ]);
            }
            Self::Vaapi => {
                if let Some(device) = device {
                    command.arg("-vaapi_device").arg(device);
                }
                command.args(["-c:v", "h264_vaapi", "-qp", "20"]);
            }
            Self::Auto => unreachable!("auto must be resolved before encoding"),
        }
    }
}

fn build_ffmpeg_command(
    plan: &ExportPlan,
    output_path: &Path,
    av1_decoder: Option<&str>,
    encoder: H264Encoder,
    device: Option<&Path>,
    graph: GraphArgument<'_>,
) -> Result<Command, String> {
    let mut command = ffmpeg_render_command()?;
    let bound_threads = matches!(graph, GraphArgument::File(_, _));
    if bound_threads {
        command.args(["-filter_complex_threads", "2"]);
    }
    let fps = format!("{}/{}", plan.fps_numerator, plan.fps_denominator);
    append_ffmpeg_inputs(&mut command, &plan.inputs, av1_decoder, &fps, bound_threads);
    graph.append_to(&mut command);
    command.args(["-map", "[vout]"]);
    append_mp4_output(&mut command, plan, encoder, device, "[aout]", output_path);
    Ok(command)
}

fn ffmpeg_render_command() -> Result<Command, String> {
    let mut command = media_command("ffmpeg")?;
    command.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-n",
        "-xerror",
    ]);
    Ok(command)
}

fn append_ffmpeg_inputs(
    command: &mut Command,
    inputs: &[ExportInput],
    av1_decoder: Option<&str>,
    fps: &str,
    bound_threads: bool,
) {
    for input in inputs {
        command.args(export_process::LOCAL_MEDIA_INPUT);
        match input.kind {
            ExportInputKind::Image { literal_image2 } => {
                if literal_image2 || !export_process::image_path_may_be_a_pattern(&input.path) {
                    export_process::allow_image_demuxer(command);
                }
                if literal_image2 {
                    export_process::literal_image_input(command);
                }
                command.args(["-loop", "1", "-framerate", fps]);
            }
            ExportInputKind::Video { .. } | ExportInputKind::Audio { .. } => {
                if input.source_in > 0.0 {
                    command.arg("-ss").arg(seconds(input.source_in));
                }
            }
        }
        if let Some(decoder) = av1_decoder
            && matches!(input.kind, ExportInputKind::Video { is_av1: true, .. })
        {
            // Decoder options are input-scoped and must precede this AV1 input.
            command.args(["-c:v", decoder]);
        }
        if bound_threads && matches!(input.kind, ExportInputKind::Video { .. }) {
            command.args(["-threads", "1"]);
        }
        command.arg("-i").arg(&input.path);
    }
}

enum GraphArgument<'a> {
    Inline(&'a str),
    File(&'a str, &'a Path),
}

impl GraphArgument<'_> {
    fn append_to(self, command: &mut Command) {
        match self {
            Self::Inline(graph) => command.args(["-filter_complex", graph]),
            Self::File(option, path) => command.arg(option).arg(path),
        };
    }
}

fn append_mp4_output(
    command: &mut Command,
    plan: &ExportPlan,
    encoder: H264Encoder,
    device: Option<&Path>,
    audio_map: &str,
    output_path: &Path,
) {
    let fps = format!("{}/{}", plan.fps_numerator, plan.fps_denominator);
    // Both streams are bounded by their own frame/sample grids. A global -t
    // rounds on the encoder timebase and can drop a valid final video frame.
    command.args([
        "-progress",
        "pipe:1",
        "-r",
        fps.as_str(),
        "-fps_mode",
        "cfr",
    ]);
    encoder.configure_export(command, device, plan.video);
    if let Some(audio) = plan.audio {
        command
            .args(["-map", audio_map, "-c:a", "aac", "-b:a"])
            .arg(format!("{}k", audio.bitrate_kbps))
            .arg("-ar")
            .arg(audio.sample_rate.to_string());
    } else {
        command.arg("-an");
    }
    command.args(["-movflags", "+faststart"]);
    command.arg(output_path);
}

fn filter_graph_file_option(control: &ExportControl) -> Result<&'static str, String> {
    let mut command = media_command("ffmpeg")?;
    command.args(["-hide_banner", "-h", "full"]);
    let legacy = export_process::run(
        &mut command,
        "Options de FFmpeg",
        Some(export_process::PROBE_TIMEOUT),
        || control.check(),
        |stdout| {
            let mut legacy = false;
            for line in BufReader::new(stdout).lines() {
                if line?.split_ascii_whitespace().next() == Some("-filter_complex_script") {
                    legacy = true;
                }
            }
            Ok(legacy)
        },
    )?;
    Ok(if legacy {
        "-filter_complex_script"
    } else {
        "-/filter_complex"
    })
}

fn run_ffmpeg_command(
    command: &mut Command,
    plan: &ExportPlan,
    control: &ExportControl,
    mut progress: impl FnMut(f64),
    write_stdin: Option<impl FnOnce(ChildStdin, &AtomicBool) -> Result<(), String> + Send>,
) -> Result<(), String> {
    let latest = Arc::new(AtomicU64::new(0));
    let writer = latest.clone();
    let mut reported = 0;
    let total_frames = plan.frame_count();
    export_process::run_with_optional_input(
        command,
        "FFmpeg",
        None,
        || {
            control.check()?;
            let current = latest.load(Ordering::Relaxed);
            if current > reported {
                reported = current;
                let ratio = current as f64 / total_frames as f64;
                progress(ratio.min(1.0));
            }
            control.check()
        },
        move |stdout| {
            let mut reader = BufReader::new(stdout);
            let mut line = Vec::with_capacity(4096);
            loop {
                line.clear();
                if reader.by_ref().take(4096).read_until(b'\n', &mut line)? == 0 {
                    return Ok(());
                }
                if let Some(value) = std::str::from_utf8(&line)
                    .ok()
                    .and_then(|line| line.strip_prefix("frame="))
                    .and_then(|value| value.trim().parse::<u64>().ok())
                {
                    writer.fetch_max(value, Ordering::Relaxed);
                }
            }
        },
        write_stdin,
    )?;
    Ok(())
}

fn media_input(
    media: &MediaReference,
    project_path: &Path,
    max_source_end: f64,
    control: &ExportControl,
) -> Result<(PathBuf, ExportInputKind), String> {
    let candidate = resolve_media_path(&media.path, project_path);
    let path = canonical_local_media_path(&candidate)
        .map_err(|_| format!("Le média « {} » est manquant ou inaccessible.", media.name))?;
    if !path.is_file() {
        return Err(format!(
            "Le média « {} » n’est pas un fichier lisible.",
            media.name
        ));
    }
    OpenOptions::new()
        .read(true)
        .open(&path)
        .map_err(|error| format!("Impossible de lire « {} » : {error}", media.name))?;

    let kind = match &media.media_type {
        MediaType::Video | MediaType::Audio => {
            let verify_error = |error| format!("Vérification de « {} » : {error}", media.name);
            let probe: super::FfprobeOutput = super::av_probe_command(&path)
                .and_then(|command| probe_json(command, control))
                .map_err(|error| {
                    if error == EXPORT_CANCELLED {
                        error
                    } else {
                        verify_error(error)
                    }
                })?;
            let (detected, metadata) = super::media_metadata(&probe).map_err(verify_error)?;
            if detected != media.media_type {
                return Err(format!(
                    "Le type de média de « {} » ne correspond pas aux flux détectés.",
                    media.name
                ));
            }
            if let Some(source_duration) = metadata
                .as_ref()
                .and_then(|metadata| metadata.get("duration_seconds"))
                .and_then(Value::as_f64)
                .filter(|duration| max_source_end > *duration + 0.001)
            {
                return Err(format!(
                    "Un clip dépasse la durée disponible dans « {} » (fin demandée {:.3} s, source {:.3} s).",
                    media.name, max_source_end, source_duration
                ));
            }
            let stream_index = |stream: &super::FfprobeStream| {
                stream
                    .index
                    .ok_or_else(|| format!("Index de flux indisponible pour « {} ».", media.name))
            };
            let audio_stream = probe.audio_stream().map(stream_index).transpose()?;
            if let Some(video) = probe.video_stream() {
                ExportInputKind::Video {
                    video_stream: stream_index(video)?,
                    audio_stream,
                    is_av1: video
                        .codec_name
                        .as_deref()
                        .is_some_and(|codec| codec.eq_ignore_ascii_case("av1")),
                }
            } else {
                ExportInputKind::Audio {
                    stream: audio_stream.ok_or_else(|| {
                        format!("« {} » ne contient pas d’audio exploitable.", media.name)
                    })?,
                }
            }
        }
        MediaType::Image => {
            if !super::is_supported_image_path(&path) {
                return Err(format!(
                    "Le format de l’image « {} » n’est pas pris en charge.",
                    media.name
                ));
            }
            // Ordinary image paths retain the existing fast path. For names that
            // can be interpreted as sequences, keep only the literal file eligible.
            let literal_image2 = export_process::image_path_may_be_a_pattern(&path)
                && probe_json::<super::FfprobeOutput>(super::av_probe_command(&path)?, control)?
                    .uses_image_demuxer();
            ExportInputKind::Image { literal_image2 }
        }
    };
    Ok((path, kind))
}

fn build_export_plan(
    project: &ProjectDocument,
    project_path: &Path,
    control: &ExportControl,
    dimensions: Option<(u32, u32)>,
    output_options: &ExportOutputOptions,
    mut checked: impl FnMut(f64),
) -> Result<ExportPlan, String> {
    control.check()?;
    validate_document(project)?;
    let project_path = canonical_existing_project_path(project_path)?;
    let (width, height) = match dimensions {
        Some((w, h)) if w >= 2 && h >= 2 && w <= 8192 && h <= 8192 && w % 2 == 0 && h % 2 == 0 => {
            (w, h)
        }
        Some(_) => {
            return Err(
                "Dimensions invalides : utilise des nombres pairs entre 2 et 8192 pixels.".into(),
            );
        }
        None => output_dimensions(&project.resolution)?,
    };
    let (fps_numerator, fps_denominator) = output_options.frame_rate(project.fps)?;
    let audio = output_options.audio()?;

    let scope = ExportScope::new(project, output_options)?;
    let mut duration = 0.0_f64;
    let mut used_media_ends = HashMap::<String, f64>::new();
    for track in &project.timeline.tracks {
        for clip in &track.clips {
            let start = frame_seconds(&clip.start, "clip start")?;
            let clip_duration = frame_seconds(&clip.duration, "clip duration")?;
            let end = start + clip_duration;
            if !end.is_finite() || end <= start {
                return Err(format!(
                    "Le clip « {} » a un intervalle temporel invalide.",
                    clip.id
                ));
            }
            duration = duration.max(end.min(scope.until));
            if scope.includes(track, clip) {
                let source_in = frame_seconds(&clip.source_in, "clip source_in")?;
                let source_end = source_in
                    + scope.duration(start, clip_duration) * clip.playback_rate.unwrap_or(1.0);
                let maximum = used_media_ends
                    .entry(clip.media_id.to_ascii_lowercase())
                    .or_default();
                *maximum = maximum.max(source_end);
            }
        }
    }
    if duration <= 0.0 || !duration.is_finite() {
        return Err("La timeline ne contient aucun clip exportable.".into());
    }

    // Keep diagnostics in project order. Probe each used file once, including
    // the furthest source time required by repeated clips.
    let used = project
        .media
        .iter()
        .filter_map(|media| {
            let id = media.id.to_ascii_lowercase();
            used_media_ends.remove(&id).map(|end| (media, end))
        })
        .collect::<Vec<_>>();
    if !used_media_ends.is_empty() {
        return Err("Un clip référence un média absent du projet.".into());
    }
    let mut resolved_media = HashMap::<String, (PathBuf, ExportInputKind)>::new();
    // A project can reference hundreds of sources. Limit simultaneous FFprobe
    // children and don't start another batch on cancellation or a failed check.
    let parallelism = std::thread::available_parallelism().map_or(2, |n| n.get().min(4));
    if !used.is_empty() {
        checked(0.0);
    }
    let mut percent = 0;
    for batch in used.chunks(parallelism) {
        control.check()?;
        if let [(media, end)] = batch {
            let input = media_input(media, &project_path, *end, control)?;
            resolved_media.insert(media.id.to_ascii_lowercase(), input);
        } else {
            let path = &project_path;
            let result = std::thread::scope(|scope| -> Result<(), String> {
                let mut tasks = Vec::with_capacity(batch.len());
                for &(media, end) in batch {
                    let job = std::thread::Builder::new()
                        .spawn_scoped(scope, move || {
                            control.check()?;
                            media_input(media, path, end, control)
                        })
                        .map_err(|e| e.to_string())?;
                    tasks.push((media, job));
                }
                for (media, job) in tasks {
                    let input = job
                        .join()
                        .map_err(|_| "La vérification du média a échoué.")??;
                    resolved_media.insert(media.id.to_ascii_lowercase(), input);
                }
                Ok(())
            });
            control.check()?;
            result?;
        }
        control.check()?;
        let next = resolved_media.len() * 100 / used.len();
        if next > percent {
            percent = next;
            checked(resolved_media.len() as f64 / used.len() as f64);
        }
    }
    control.check()?;

    let mut inputs = Vec::new();
    let mut clips = Vec::new();
    // The editor lists V1 first; the monitor composites lower visual tracks first.
    let tracks = &project.timeline.tracks;
    let visual = tracks.iter().rev().filter(|t| t.kind == MediaType::Video);
    let sounds = tracks.iter().filter(|t| t.kind == MediaType::Audio);
    for track in visual.chain(sounds) {
        let mut track_clips = track
            .clips
            .iter()
            .filter(|clip| scope.includes(track, clip))
            .collect::<Vec<_>>();
        track_clips.sort_by(|left, right| {
            frame_seconds(&left.start, "clip start")
                .unwrap_or(0.0)
                .total_cmp(&frame_seconds(&right.start, "clip start").unwrap_or(0.0))
        });
        for clip in track_clips {
            append_export_clip(
                clip,
                track,
                &scope,
                &resolved_media,
                &mut inputs,
                &mut clips,
            )?;
        }
    }

    Ok(ExportPlan {
        inputs,
        clips,
        width,
        height,
        fps_numerator,
        fps_denominator,
        duration,
        video: None,
        audio,
    })
}

fn export_has_solo(project: &ProjectDocument) -> bool {
    project
        .timeline
        .tracks
        .iter()
        .any(|track| track.audio.as_ref().is_some_and(|audio| audio.solo))
}

// Authorization, probing and rendering all use the same end boundary. Derive
// it from the visual clips on the actual output grid, never from a UI timecode.
struct ExportScope {
    until: f64,
    include_audio: bool,
    any_solo: bool,
    fps: (u32, u32),
    stills: std::collections::HashSet<String>,
}

impl ExportScope {
    fn new(project: &ProjectDocument, options: &ExportOutputOptions) -> Result<Self, String> {
        let mut until = f64::INFINITY;
        let (num, den) = options.frame_rate(project.fps)?;
        if options.stop_at_last_picture {
            until = 0.0;
            for track in &project.timeline.tracks {
                if track.kind != MediaType::Video {
                    continue;
                }
                for clip in &track.clips {
                    if clip.transform.is_some_and(|t| t.opacity == 0.0) {
                        continue;
                    }
                    let start = frame_seconds(&clip.start, "clip start")?;
                    let end = start + frame_seconds(&clip.duration, "clip duration")?;
                    if first_frame_at(start, num, den) < first_frame_at(end, num, den) {
                        until = until.max(end);
                    }
                }
            }
            if until <= 0.0 {
                return Err("La timeline ne contient aucun clip exportable.".into());
            }
        }
        Ok(Self {
            until,
            include_audio: options.audio()?.is_some(),
            any_solo: export_has_solo(project),
            fps: (num, den),
            stills: project
                .media
                .iter()
                .filter(|m| m.media_type == MediaType::Image)
                .map(|m| m.id.to_ascii_lowercase())
                .collect(),
        })
    }

    fn includes(&self, track: &TimelineTrack, clip: &TimelineClip) -> bool {
        // Adjacent edges can come from different rational timebases.
        let Ok(start) = frame_seconds(&clip.start, "clip start") else {
            return false;
        };
        if start >= self.until - 1e-9 {
            return false;
        }
        let (num, den) = self.fps;
        if track.kind == MediaType::Video
            && !clip.transform.is_some_and(|t| t.opacity == 0.0)
            && let Ok(duration) = frame_seconds(&clip.duration, "clip duration")
            && first_frame_at(start, num, den)
                < first_frame_at((start + duration).min(self.until), num, den)
        {
            return true;
        }
        self.include_audio
            && effective_clip_audio(track, clip, self.any_solo).0
            && !self.stills.contains(&clip.media_id.to_ascii_lowercase())
    }

    fn duration(&self, start: f64, duration: f64) -> f64 {
        duration.min(self.until - start)
    }
}

fn effective_clip_audio(track: &TimelineTrack, clip: &TimelineClip, any_solo: bool) -> (bool, f64) {
    let track_audio = track.audio.as_ref();
    let clip_audio = clip.audio.as_ref();
    let track_audible = !track_audio.is_some_and(|settings| settings.muted)
        && (!any_solo || track_audio.is_some_and(|settings| settings.solo));
    let clip_audible = !clip_audio.is_some_and(|settings| settings.muted);
    (
        track_audible && clip_audible,
        track_audio.map_or(0.0, |settings| settings.volume_db)
            + clip_audio.map_or(0.0, |settings| settings.volume_db),
    )
}

fn append_export_clip(
    clip: &TimelineClip,
    track: &TimelineTrack,
    scope: &ExportScope,
    resolved_media: &HashMap<String, (PathBuf, ExportInputKind)>,
    inputs: &mut Vec<ExportInput>,
    clips: &mut Vec<ExportClip>,
) -> Result<(), String> {
    let media_key = clip.media_id.to_ascii_lowercase();
    let (path, kind) = resolved_media
        .get(&media_key)
        .ok_or_else(|| "Un clip référence un média absent du plan d’export.".to_string())?;
    let input_index = inputs.len();
    let source_in = frame_seconds(&clip.source_in, "clip source_in")?;
    let start = frame_seconds(&clip.start, "clip start")?;
    let duration = scope.duration(start, frame_seconds(&clip.duration, "clip duration")?);
    let (audio_enabled, audio_gain_db) = effective_clip_audio(track, clip, scope.any_solo);
    inputs.push(ExportInput {
        path: path.clone(),
        kind: *kind,
        source_in,
    });
    clips.push(ExportClip {
        input_index,
        kind: *kind,
        start,
        duration,
        playback_rate: clip.playback_rate.unwrap_or(1.0),
        transform: clip.transform,
        audio_enabled,
        audio_gain_db,
    });
    Ok(())
}

fn first_frame_at(time: f64, numerator: u32, denominator: u32) -> u64 {
    // Keep boundaries aligned to the output grid despite roundoff.
    (time * f64::from(numerator) / f64::from(denominator) - 1e-8).ceil() as u64
}

fn audio_sample(time: f64) -> u64 {
    (time * 48_000.0).round() as u64
}

impl ExportClip {
    fn video_stream(self) -> Option<u32> {
        match self.kind {
            ExportInputKind::Video { video_stream, .. } => Some(video_stream),
            ExportInputKind::Image { .. } => Some(0),
            ExportInputKind::Audio { .. } => None,
        }
    }

    fn audio_stream(self) -> Option<u32> {
        if !self.audio_enabled {
            return None;
        }
        match self.kind {
            ExportInputKind::Video { audio_stream, .. } => audio_stream,
            ExportInputKind::Audio { stream } => Some(stream),
            ExportInputKind::Image { .. } => None,
        }
    }

    fn video_timing(self) -> String {
        if self.playback_rate == 1.0 {
            "setpts=PTS-STARTPTS".into()
        } else {
            format!("settb=AVTB,setpts=(PTS-STARTPTS)/{:.9}", self.playback_rate)
        }
    }
}

fn append_audio_graph(graph: &mut String, clips: &[ExportClip], start_sample: u64, length: u64) {
    use std::fmt::Write as _;

    let mut labels = String::new();
    let mut count = 0;
    for clip in clips {
        let Some(stream) = clip.audio_stream() else {
            continue;
        };
        let start = audio_sample(clip.start);
        let len = audio_sample(clip.start + clip.duration) - start;
        if len == 0 {
            continue;
        }
        let delay = start - start_sample;
        let tempo = if clip.playback_rate == 1.0 {
            String::new()
        } else if !(0.5..=2.0).contains(&clip.playback_rate) {
            // Keep each WSOLA pass in its pitch-preserving 0.5–2 range.
            let step = clip.playback_rate.sqrt();
            format!(",atempo={step:.9},atempo={step:.9}")
        } else {
            format!(",atempo={:.9}", clip.playback_rate)
        };
        // Generate timeline gaps incrementally instead of allocating an adelay
        // buffer proportional to the gap for every clip.
        let label = if delay > 0 {
            format!("sound{count}")
        } else {
            format!("aud{count}")
        };
        // Resampling fills a leading source timestamp gap before speed and gain.
        let _ = write!(
            graph,
            "[{}:{stream}]aresample=48000:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=end_sample={}{tempo},atrim=end_sample={len},asetpts=N/SR/TB,volume={:.3}dB[{label}];",
            clip.input_index,
            audio_sample(clip.duration * clip.playback_rate),
            clip.audio_gain_db,
        );
        if delay > 0 {
            let _ = write!(
                graph,
                "anullsrc=r=48000:cl=stereo,atrim=end_sample={delay}[gap{count}];[gap{count}][{label}]concat=n=2:v=0:a=1[aud{count}];"
            );
        }
        let _ = write!(labels, "[aud{count}]");
        count += 1;
    }
    if count == 0 {
        graph.push_str("anullsrc=r=48000:cl=stereo,");
    } else {
        // FFmpeg 6.1 drops queued samples from the first amix input at EOF.
        // Give that input a bounded silent clock so all clip inputs are drained.
        graph.push_str(&format!(
            "anullsrc=r=48000:cl=stereo,atrim=end_sample={length}[clock];[clock]{labels}amix=inputs={}:duration=longest:normalize=0,apad=whole_len={length},",
            count + 1,
        ));
    }
    graph.push_str(&format!("atrim=end_sample={length},asetpts=N/SR/TB[aout]"));
}

fn video_clip_filter(
    clip: ExportClip,
    fps: &str,
    dimensions: (u32, u32),
    frames: Range<u64>,
) -> String {
    let (width, height) = dimensions;
    let stream = clip.video_stream().expect("visual clip");
    let timing = clip.video_timing();
    let duration = seconds(clip.duration * clip.playback_rate);
    let Range { start, end } = frames;
    // Keep the clip's sampling phase across an occlusion, and hold the final
    // decoded frame across cadence rounding at the clip boundary.
    let zoom = clip.transform.map_or(1.0, |t| t.zoom / 100.0);
    let scaled = |size| (((f64::from(size) * zoom / 2.0).round() as u32).max(1)) * 2;
    let mut filter = format!(
        "[{}:{stream}]trim=duration={duration},{timing},fps={fps}:eof_action=pass,tpad=stop_mode=clone:stop=-1,trim=start_frame={start}:end_frame={end},setpts=PTS-STARTPTS,scale={}:{}:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1",
        clip.input_index,
        scaled(width),
        scaled(height),
    );
    if let Some(t) = clip.transform {
        if t.rotation != 0.0 || t.opacity != 100.0 {
            filter.push_str(",format=yuva420p");
        }
        match t.rotation {
            0.0 => {}
            90.0 => filter.push_str(",transpose=clock"),
            -90.0 => filter.push_str(",transpose=cclock"),
            180.0 | -180.0 => filter.push_str(",hflip,vflip"),
            _ => {
                let angle = t.rotation.to_radians();
                filter.push_str(&format!(
                    ",rotate={angle:.10}:ow=ceil(rotw({angle:.10})/2)*2:oh=ceil(roth({angle:.10})/2)*2:c=black@0"
                ));
            }
        }
        if t.opacity != 100.0 {
            filter.push_str(&format!(",lut=a=val*{:.8}", t.opacity / 100.0));
        }
    }
    filter
}

fn layer_position(clip: ExportClip) -> String {
    let (x, y) = clip.transform.map_or((0.0, 0.0), |t| (t.x, t.y));
    format!("x=(W-w)/2+W*({x:.6})/100:y=(H-h)/2+H*({y:.6})/100")
}

fn build_filter_graph(
    clips: &[ExportClip],
    dimensions: (u32, u32),
    fps_numerator: u32,
    fps_denominator: u32,
    duration: f64,
    include_audio: bool,
    encoder: H264Encoder,
) -> String {
    let (width, height) = dimensions;
    let fps = format!("{fps_numerator}/{fps_denominator}");
    // FFmpeg 6 does not advance the overlay's n during the leading gap.
    // Recover the frame index from the base timestamp on the output grid.
    let frame_at_timestamp = format!("floor(t*{fps_numerator}/{fps_denominator}+0.5)");
    let first_frame = |time| first_frame_at(time, fps_numerator, fps_denominator);
    let frames = first_frame(duration).max(1);
    let mut graph = format!(
        "color=c=black:s={width}x{height}:r={fps},trim=end_frame={frames},format=yuv420p[base0]"
    );
    let mut visual_index = 0_usize;
    for clip in clips {
        let start = first_frame(clip.start);
        let end = first_frame(clip.start + clip.duration);
        if clip.video_stream().is_none()
            || start == end
            || clip.transform.is_some_and(|t| t.opacity == 0.0)
        {
            continue;
        }
        let label = format!("vis{visual_index}");
        let next_base = format!("base{}", visual_index + 1);
        let filter = video_clip_filter(*clip, &fps, (width, height), 0..end - start);
        let position = layer_position(*clip);
        graph.push_str(&format!(
            ";{filter},setpts=PTS+{start}[{label}];[base{}][{label}]overlay={position}:eof_action=pass:repeatlast=0:shortest=0:enable='gte({frame_at_timestamp},{start})*lt({frame_at_timestamp},{end})'[{next_base}]",
            visual_index
        ));
        visual_index += 1;
    }

    graph.push_str(&format!(";[base{visual_index}]trim=end_frame={frames}"));
    encoder.finish_video_graph(&mut graph, "[vout]");
    if include_audio {
        graph.push(';');
        append_audio_graph(&mut graph, clips, 0, audio_sample(duration).max(1));
    }
    graph
}

fn probe_json<T: serde::de::DeserializeOwned>(
    mut command: Command,
    control: &ExportControl,
) -> Result<T, String> {
    let (output, truncated) = export_process::run(
        &mut command,
        "FFprobe",
        Some(export_process::PROBE_TIMEOUT),
        || control.check(),
        |stdout| export_process::drain_bounded(stdout, PROBE_OUTPUT_LIMIT),
    )?;
    if truncated {
        return Err("La réponse de FFprobe dépasse la taille maximale autorisée.".into());
    }
    serde_json::from_slice(&output).map_err(|error| format!("Réponse FFprobe invalide : {error}"))
}

fn run_ffprobe_controlled(path: &Path, control: &ExportControl) -> Result<Value, String> {
    let mut command = media_command("ffprobe")?;
    command.args([
        "-v",
        "error",
        "-show_entries",
        "format=format_name,duration:stream=codec_type,codec_name,width,height,avg_frame_rate,duration,sample_rate,nb_frames,bit_rate",
        "-of",
        "json",
    ]);
    command.args(export_process::LOCAL_MEDIA_INPUT).arg(path);
    probe_json(command, control)
}

fn verify_export(path: &Path, plan: &ExportPlan, control: &ExportControl) -> Result<(), String> {
    let output = run_ffprobe_controlled(path, control)?;
    let streams = output
        .get("streams")
        .and_then(Value::as_array)
        .ok_or_else(|| "Le MP4 exporté ne contient aucun flux détectable.".to_string())?;
    let video = streams
        .iter()
        .find(|stream| stream.get("codec_type").and_then(Value::as_str) == Some("video"))
        .ok_or_else(|| "Le MP4 exporté ne contient pas de flux vidéo.".to_string())?;
    let audio = streams
        .iter()
        .find(|stream| stream.get("codec_type").and_then(Value::as_str) == Some("audio"));
    if video.get("codec_name").and_then(Value::as_str) != Some("h264") {
        return Err("Le MP4 exporté ne contient pas le flux H.264 attendu.".into());
    }
    match (plan.audio, audio) {
        (None, None) => {}
        (Some(expected), Some(stream))
            if stream["codec_name"] == "aac"
                && stream["sample_rate"]
                    .as_str()
                    .and_then(|rate| rate.parse().ok())
                    == Some(expected.sample_rate) => {}
        (None, Some(_)) => {
            return Err("Le MP4 contient un flux audio malgré l’option sans audio.".into());
        }
        _ => return Err("Le flux AAC attendu est absent ou sa fréquence est incorrecte.".into()),
    }
    let format_names = output
        .get("format")
        .and_then(|format| format.get("format_name"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    if !format_names
        .split(',')
        .any(|name| name == "mp4" || name == "mov")
    {
        return Err("FFprobe n’identifie pas le conteneur exporté comme un MP4.".into());
    }
    if video.get("width").and_then(Value::as_u64) != Some(plan.width as u64)
        || video.get("height").and_then(Value::as_u64) != Some(plan.height as u64)
    {
        return Err("La résolution du MP4 exporté ne correspond pas au projet.".into());
    }
    let expected_rate = format!("{}/{}", plan.fps_numerator, plan.fps_denominator);
    if video.get("avg_frame_rate").and_then(Value::as_str) != Some(expected_rate.as_str()) {
        return Err("La cadence du MP4 exporté ne correspond pas aux réglages de sortie.".into());
    }
    let expected_frames = plan.frame_count();
    let actual_frames = video["nb_frames"]
        .as_str()
        .and_then(|value| value.parse::<u64>().ok());
    if actual_frames != Some(expected_frames) {
        return Err(format!(
            "Le MP4 exporté contient {} images sur les {expected_frames} attendues.",
            video["nb_frames"]
        ));
    }
    let actual_duration = output
        .get("format")
        .and_then(|format| format.get("duration"))
        .and_then(|duration| duration.as_str())
        .and_then(|duration| duration.parse::<f64>().ok())
        .ok_or_else(|| "FFprobe n’a pas pu lire la durée du MP4 exporté.".to_string())?;
    let tolerance = 1.0 / (plan.fps_numerator as f64 / plan.fps_denominator as f64) + 0.05;
    if !actual_duration.is_finite() || (actual_duration - plan.duration).abs() > tolerance {
        return Err(format!(
            "La durée exportée ({actual_duration:.3} s) s’écarte trop de la timeline ({:.3} s).",
            plan.duration
        ));
    }
    Ok(())
}

#[derive(Default)]
struct ExportVideoSettings<'a> {
    initial_decoder: Option<&'a str>,
    encoder: H264Encoder,
    dimensions: Option<(u32, u32)>,
    encoding: Option<(VideoQuality, Option<f64>)>,
}

fn export_controlled_with_settings(
    project: &ProjectDocument,
    project_path: &Path,
    requested_output_path: &Path,
    control: &ExportControl,
    mut progress: impl FnMut(ExportStage, f64),
    video: ExportVideoSettings<'_>,
    output_options: &ExportOutputOptions,
) -> Result<ExportResult, String> {
    let ExportVideoSettings {
        initial_decoder,
        encoder,
        dimensions,
        encoding,
    } = video;
    control.check()?;
    let project_path = canonical_existing_project_path(project_path)?;
    if !requested_output_path.is_absolute() {
        return Err("Choisissez un emplacement complet pour le fichier MP4.".into());
    }
    if !requested_output_path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("mp4"))
    {
        return Err("Le fichier de sortie doit utiliser l’extension .mp4.".into());
    }
    let parent = requested_output_path
        .parent()
        .filter(|parent| parent.is_dir())
        .ok_or_else(|| {
            "Le dossier de destination n’existe pas ou n’est pas accessible.".to_string()
        })?;
    let parent = fs::canonicalize(parent)
        .map_err(|error| format!("Impossible d’accéder au dossier de destination : {error}"))?;
    let name = requested_output_path
        .file_name()
        .ok_or_else(|| "Le nom du fichier MP4 est invalide.".to_string())?;
    let output_path = parent.join(name);
    if fs::symlink_metadata(&output_path).is_ok() {
        return Err("Ce fichier existe déjà. Choisissez un autre nom pour le conserver.".into());
    }

    let mut plan = build_export_plan(
        project,
        &project_path,
        control,
        dimensions,
        output_options,
        |ratio| progress(ExportStage::CheckingSources, ratio),
    )?;
    if let Some((quality, bitrate)) = encoding {
        plan.video = Some(VideoEncoding::resolve(quality, bitrate, &plan)?);
    }
    control.check()?;

    let mut device: Option<PathBuf> = None;
    let mut encoder = encoder;
    let mut fallback_reason = None;
    if encoder == H264Encoder::Auto || encoder == H264Encoder::Vaapi {
        control.check()?;
        let available = detect_h264_encoders(false)?;
        control.check()?;
        let chosen = if encoder == H264Encoder::Auto {
            available.first()
        } else {
            available.iter().find(|item| item.encoder == "h264_vaapi")
        };
        if let Some(item) = chosen {
            encoder = match item.encoder {
                "h264_nvenc" => H264Encoder::Nvenc,
                "h264_amf" => H264Encoder::Amf,
                "h264_qsv" => H264Encoder::Qsv,
                "h264_vaapi" => H264Encoder::Vaapi,
                _ => H264Encoder::Libx264,
            };
            device = item.device.as_ref().map(PathBuf::from);
        } else {
            encoder = H264Encoder::Libx264;
            fallback_reason = Some("Aucun encodeur matériel compatible détecté.".to_string());
        }
    }
    if (dimensions.is_some() || plan.video.is_some() || output_options.frame_rate.is_some())
        && let Err(error) = probe_export_dimensions(encoder, device.as_deref(), &plan, control)
    {
        control.check()?;
        if encoder == H264Encoder::Libx264 {
            return Err(format!(
                "L’encodeur CPU refuse les réglages vidéo : {error}"
            ));
        }
        if let Err(cpu_error) = probe_export_dimensions(H264Encoder::Libx264, None, &plan, control)
        {
            control.check()?;
            return Err(format!(
                "Les encodeurs matériel et CPU refusent les réglages vidéo. Matériel : {error}. CPU : {cpu_error}"
            ));
        }
        control.check()?;
        encoder = H264Encoder::Libx264;
        fallback_reason = Some(format!(
            "Réglages vidéo refusés par l’encodeur matériel : {error}"
        ));
    }
    let temporary = TemporaryExport::create(&parent)?;
    let temp_output = temporary.mp4();
    let graph_path = temporary.0.join("filters.ffgraph");
    let grouped = batches::needed(&plan);
    let batch_audio = if grouped {
        let option = filter_graph_file_option(control)?;
        let audio = batches::prepare_audio(&plan, &temporary, option, control, || {
            progress(ExportStage::MixingAudio, 0.0);
        })?;
        Some((option, audio))
    } else {
        None
    };
    let decoders = if plan.has_av1_video() {
        available_av1_fallback_decoders()
    } else {
        Vec::new()
    };
    let initial_decoder = initial_decoder.or_else(|| {
        (!grouped
            && prefer_cuvid(&plan, &decoders, |input, decoder| {
                sample_av1_decoder(input, decoder, control)
            }))
        .then_some("av1_cuvid")
    });
    control.check()?;
    let mut first_attempt = true;
    let (used_encoder, retry_reason) = run_bounded_fallbacks(
        encoder,
        initial_decoder,
        &decoders,
        plan.has_av1_video(),
        |attempt_encoder, decoder| {
            control.check()?;
            if !first_attempt {
                match fs::remove_file(&temp_output) {
                    Ok(()) => {}
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Err(error) => {
                        return Err(format!(
                            "Impossible de retirer le fichier temporaire : {error}"
                        ));
                    }
                }
                control.check()?;
            }
            first_attempt = false;
            progress(ExportStage::Encoding, 0.0);
            let report = |ratio| progress(ExportStage::Encoding, ratio);
            if let Some((option, audio)) = &batch_audio {
                return batches::encode(
                    &plan,
                    &temporary,
                    option,
                    audio,
                    batches::Codecs {
                        decoder,
                        encoder: attempt_encoder,
                        device: device.as_deref(),
                    },
                    control,
                    report,
                );
            }
            // A CPU retry must not reuse the VAAPI upload, even for graph files.
            let graph = plan.filter_graph(attempt_encoder);
            let graph_argument = if graph.len() > 8_192 {
                let option = filter_graph_file_option(control)?;
                write_export_graph(&graph_path, &graph)?;
                GraphArgument::File(option, &graph_path)
            } else {
                GraphArgument::Inline(&graph)
            };
            let mut command = build_ffmpeg_command(
                &plan,
                &temp_output,
                decoder,
                attempt_encoder,
                device.as_deref(),
                graph_argument,
            )?;
            run_ffmpeg_command(
                &mut command,
                &plan,
                control,
                report,
                None::<fn(ChildStdin, &AtomicBool) -> Result<(), String>>,
            )
        },
    )?;
    encoder = used_encoder;
    if retry_reason.is_some() {
        fallback_reason = retry_reason;
    }
    progress(ExportStage::Verifying, 1.0);
    control.check()?;
    if !temp_output.is_file()
        || fs::metadata(&temp_output)
            .map(|metadata| metadata.len())
            .unwrap_or(0)
            == 0
    {
        return Err("FFmpeg s’est terminé sans produire de fichier MP4 valide.".into());
    }
    verify_export(&temp_output, &plan, control)?;
    control.publish(&temp_output, &output_path)?;
    progress(ExportStage::Complete, 1.0);
    Ok(ExportResult {
        output_path: output_path.to_string_lossy().into_owned(),
        width: plan.width,
        height: plan.height,
        fps_numerator: plan.fps_numerator,
        fps_denominator: plan.fps_denominator,
        duration_seconds: plan.duration,
        encoder_used: match encoder {
            H264Encoder::Libx264 => "libx264",
            H264Encoder::Nvenc => "h264_nvenc",
            H264Encoder::Amf => "h264_amf",
            H264Encoder::Qsv => "h264_qsv",
            H264Encoder::Vaapi => "h264_vaapi",
            H264Encoder::Auto => unreachable!(),
        }
        .into(),
        fallback_reason,
    })
}

#[tauri::command]
pub fn prepare_timeline_export(
    window: tauri::WebviewWindow,
    request_id: String,
    jobs: tauri::State<'_, ExportJobs>,
) -> Result<(), String> {
    jobs.prepare(window.label(), &request_id)
}

#[tauri::command]
pub fn cancel_timeline_export(
    window: tauri::WebviewWindow,
    request_id: String,
    abandon: bool,
    jobs: tauri::State<'_, ExportJobs>,
) -> bool {
    jobs.cancel_request(window.label(), &request_id, abandon)
}

fn authorize_export_media(
    project: &ProjectDocument,
    options: &ExportOutputOptions,
    mut authorize: impl FnMut(&str) -> Result<(), String>,
) -> Result<(), String> {
    let scope = &ExportScope::new(project, options)?;
    let used: std::collections::HashSet<_> = project
        .timeline
        .tracks
        .iter()
        .flat_map(|track| {
            track
                .clips
                .iter()
                .filter(move |clip| scope.includes(track, clip))
        })
        .map(|clip| clip.media_id.to_ascii_lowercase())
        .collect();
    for media in &project.media {
        if used.contains(&media.id.to_ascii_lowercase()) {
            authorize(&media.path)?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn export_timeline_mp4(
    window: tauri::WebviewWindow,
    project: ProjectDocument,
    project_path: String,
    session_id: String,
    output_path: String,
    request_id: String,
    encoder: Option<H264Encoder>,
    width: Option<u32>,
    height: Option<u32>,
    quality: Option<VideoQuality>,
    video_bitrate_mbps: Option<f64>,
    output_options: Option<ExportOutputOptions>,
) -> Result<ExportResult, String> {
    // Own the prepared request before fallible checks. Every early return now
    // releases the reservation, even if the caller cannot send an abandon IPC.
    let app = window.app_handle().clone();
    let control = app
        .state::<ExportJobs>()
        .claim(window.label(), &request_id)?;
    let reservation = ExportReservation(app.clone());
    control.check()?;
    let _work = crate::app_updates::AppUpdates::begin_work(window.app_handle())?;
    let dimensions = match (width, height) {
        (None, None) => None,
        (Some(w), Some(h)) => Some((w, h)),
        _ => return Err("Les deux dimensions doivent être fournies.".into()),
    };
    if super::media_project_path(&app, &session_id)?.as_deref() != Some(project_path.as_str()) {
        return Err("mediaPreviewDenied".into());
    }
    let output_options = output_options.unwrap_or_default();
    authorize_export_media(&project, &output_options, |path| {
        control.check()?;
        super::require_media_reference(&app, &session_id, path).map(|_| ())
    })?;
    tauri::async_runtime::spawn_blocking(move || {
        let reservation = reservation;
        reservation
            .0
            .state::<crate::local_agent::AgentState>()
            .release_idle_cuda();
        let result = export_controlled_with_settings(
            &project,
            Path::new(&project_path),
            Path::new(&output_path),
            &control,
            |stage, progress| {
                let _ = window.emit(
                    "timeline-export-progress",
                    ExportProgress {
                        request_id: request_id.clone(),
                        progress,
                        stage,
                    },
                );
            },
            ExportVideoSettings {
                initial_decoder: None,
                encoder: encoder.unwrap_or_default(),
                dimensions,
                encoding: quality
                    .or_else(|| video_bitrate_mbps.map(|_| VideoQuality::Standard))
                    .map(|quality| (quality, video_bitrate_mbps)),
            },
            &output_options,
        );
        drop(reservation);
        result
    })
    .await
    .map_err(|error| format!("Le traitement d’export s’est interrompu : {error}"))?
}

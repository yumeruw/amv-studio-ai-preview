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

#[derive(Default)]
pub struct ProxyJobs {
    jobs: Mutex<HashMap<String, (String, String, Arc<ExportControl>)>>,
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
            for (_, (_, _, control)) in jobs.iter() {
                control.cancel();
            }
        }
        self.wake_waiters();
    }
    pub fn cancel_session(&self, session_id: &str) {
        if let Ok(jobs) = self.jobs.lock() {
            for (_, (session, _, control)) in jobs.iter() {
                if session == session_id {
                    control.cancel();
                }
            }
        }
        self.wake_waiters();
    }

    pub fn cancel_owner(&self, owner: &str) {
        if let Ok(jobs) = self.jobs.lock() {
            for (_, (_, job_owner, control)) in jobs.iter() {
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
        if self.acquired {
            if let Ok(mut busy) = jobs.busy.lock() {
                *busy = false;
            }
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
    fn filter_graph(&self) -> String {
        build_filter_graph(
            &self.clips,
            self.width,
            self.height,
            self.fps_numerator,
            self.fps_denominator,
            self.duration,
            self.audio.is_some(),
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
    match resolution {
        "480p" => Ok((854, 480)),
        "720p" => Ok((1280, 720)),
        "1080p" => Ok((1920, 1080)),
        "1440p" => Ok((2560, 1440)),
        "2160p" => Ok((3840, 2160)),
        _ => Err("La résolution du projet n’est pas prise en charge pour l’export.".into()),
    }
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

#[cfg(test)]
fn generate_video_proxy(
    source: &Path,
    destination: &Path,
    control: &ExportControl,
) -> Result<(), String> {
    let parent = destination
        .parent()
        .filter(|p| p.is_dir())
        .ok_or("Dossier de proxy introuvable.")?;
    if fs::symlink_metadata(destination).is_ok() {
        return Err("Le fichier proxy existe déjà.".into());
    }
    let source = super::canonical_video_preview_path(source)?;
    let temp = render_video_proxy(&source, parent, control, 720)?;
    control.publish(&temp.mp4(), destination)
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
    let width = if height == 480 { 854 } else { 1280 };
    let scale = format!(
        "[0:v:0]scale=w='min({width},iw)':h='min({height},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2[proxy]"
    );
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
                &scale,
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
        let directory = crate::test_paths::dir(&app, "cache")?.join("validated-video-proxies");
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
        .ok();
    let Some(output) = output else {
        return None;
    };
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
    if device.is_some() {
        command.args([
            "-vf",
            "format=nv12,hwupload",
            "-c:v",
            "h264_vaapi",
            "-qp",
            "20",
        ]);
    } else {
        encoder.configure(&mut command, None);
    }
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
    if !refresh {
        if let Some(result) = cache.as_ref() {
            return Ok(result.clone());
        }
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
                command.args([
                    "-vf",
                    "format=nv12,hwupload",
                    "-c:v",
                    "h264_vaapi",
                    "-rc_mode",
                    "VBR",
                ]);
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
                command.args([
                    "-vf",
                    "format=nv12,hwupload",
                    "-c:v",
                    "h264_vaapi",
                    "-qp",
                    "20",
                ]);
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
            duration = duration.max(end);
            if audio.is_some() || track.kind != MediaType::Audio {
                let source_in = frame_seconds(&clip.source_in, "clip source_in")?;
                let source_end = source_in + clip_duration * clip.playback_rate.unwrap_or(1.0);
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

    let media_by_id = project
        .media
        .iter()
        .map(|media| (media.id.to_ascii_lowercase(), media))
        .collect::<HashMap<_, _>>();
    let mut resolved_media = HashMap::<String, (PathBuf, ExportInputKind)>::new();
    for (media_id, max_source_end) in used_media_ends {
        control.check()?;
        let media = media_by_id
            .get(&media_id)
            .ok_or_else(|| "Un clip référence un média absent du projet.".to_string())?;
        let (path, kind) = media_input(media, &project_path, max_source_end, control)?;
        resolved_media.insert(media_id, (path, kind));
    }

    let mut inputs = Vec::new();
    let mut clips = Vec::new();
    let any_solo = project
        .timeline
        .tracks
        .iter()
        .any(|track| track.audio.as_ref().is_some_and(|audio| audio.solo));
    // The editor lists V1 first; the monitor composites lower visual tracks first.
    for track in project
        .timeline
        .tracks
        .iter()
        .rev()
        .filter(|track| track.kind == MediaType::Video)
    {
        let mut track_clips = track.clips.iter().collect::<Vec<_>>();
        track_clips.sort_by(|left, right| {
            frame_seconds(&left.start, "clip start")
                .unwrap_or(0.0)
                .total_cmp(&frame_seconds(&right.start, "clip start").unwrap_or(0.0))
        });
        for clip in track_clips {
            let (audio_enabled, audio_gain_db) = effective_clip_audio(track, clip, any_solo);
            append_export_clip(
                clip,
                audio_enabled,
                audio_gain_db,
                &resolved_media,
                &mut inputs,
                &mut clips,
            )?;
        }
    }
    for track in project
        .timeline
        .tracks
        .iter()
        .filter(|track| audio.is_some() && track.kind == MediaType::Audio)
    {
        let mut track_clips = track.clips.iter().collect::<Vec<_>>();
        track_clips.sort_by(|left, right| {
            frame_seconds(&left.start, "clip start")
                .unwrap_or(0.0)
                .total_cmp(&frame_seconds(&right.start, "clip start").unwrap_or(0.0))
        });
        for clip in track_clips {
            let (audio_enabled, audio_gain_db) = effective_clip_audio(track, clip, any_solo);
            append_export_clip(
                clip,
                audio_enabled,
                audio_gain_db,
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
    audio_enabled: bool,
    audio_gain_db: f64,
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
    let duration = frame_seconds(&clip.duration, "clip duration")?;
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
    format!(
        "[{}:{stream}]trim=duration={duration},{timing},fps={fps}:eof_action=pass,tpad=stop_mode=clone:stop=-1,trim=start_frame={start}:end_frame={end},setpts=PTS-STARTPTS,scale={width}:{height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=yuv420p",
        clip.input_index,
    )
}

fn build_filter_graph(
    clips: &[ExportClip],
    width: u32,
    height: u32,
    fps_numerator: u32,
    fps_denominator: u32,
    duration: f64,
    include_audio: bool,
) -> String {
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
        if clip.video_stream().is_none() || start == end {
            continue;
        }
        let label = format!("vis{visual_index}");
        let next_base = format!("base{}", visual_index + 1);
        let filter = video_clip_filter(*clip, &fps, (width, height), 0..end - start);
        graph.push_str(&format!(
            ";{filter},setpts=PTS+{start}[{label}];[base{}][{label}]overlay=x=0:y=0:eof_action=pass:repeatlast=0:shortest=0:enable='gte({frame_at_timestamp},{start})*lt({frame_at_timestamp},{end})'[{next_base}]",
            visual_index
        ));
        visual_index += 1;
    }

    graph.push_str(&format!(
        ";[base{visual_index}]trim=end_frame={frames}[vout]"
    ));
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

#[cfg(test)]
fn run_ffprobe(path: &Path) -> Result<Value, String> {
    run_ffprobe_controlled(path, &ExportControl::default())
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

#[cfg(test)]
fn export_to_path(
    project: &ProjectDocument,
    project_path: &Path,
    output_path: &Path,
    progress: impl FnMut(f64),
) -> Result<ExportResult, String> {
    export_controlled(
        project,
        project_path,
        output_path,
        &ExportControl::default(),
        progress,
    )
}

#[cfg(test)]
fn export_controlled(
    project: &ProjectDocument,
    project_path: &Path,
    requested_output_path: &Path,
    control: &ExportControl,
    progress: impl FnMut(f64),
) -> Result<ExportResult, String> {
    export_controlled_with_decoder(
        project,
        project_path,
        requested_output_path,
        control,
        progress,
        None,
        H264Encoder::default(),
    )
}

#[cfg(test)]
fn export_controlled_with_decoder(
    project: &ProjectDocument,
    project_path: &Path,
    requested_output_path: &Path,
    control: &ExportControl,
    mut progress: impl FnMut(f64),
    initial_decoder: Option<&str>,
    encoder: H264Encoder,
) -> Result<ExportResult, String> {
    export_controlled_with_settings(
        project,
        project_path,
        requested_output_path,
        control,
        |stage, ratio| match stage {
            ExportStage::MixingAudio => {}
            ExportStage::Encoding => progress(ratio.min(0.98)),
            ExportStage::Verifying => progress(0.99),
            ExportStage::Complete => progress(1.0),
        },
        initial_decoder,
        encoder,
        None,
        None,
        &ExportOutputOptions::default(),
    )
}

fn export_controlled_with_settings(
    project: &ProjectDocument,
    project_path: &Path,
    requested_output_path: &Path,
    control: &ExportControl,
    mut progress: impl FnMut(ExportStage, f64),
    initial_decoder: Option<&str>,
    encoder: H264Encoder,
    dimensions: Option<(u32, u32)>,
    video_settings: Option<(VideoQuality, Option<f64>)>,
    output_options: &ExportOutputOptions,
) -> Result<ExportResult, String> {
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

    let mut plan = build_export_plan(project, &project_path, control, dimensions, output_options)?;
    if let Some((quality, bitrate)) = video_settings {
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
    if dimensions.is_some() || plan.video.is_some() || output_options.frame_rate.is_some() {
        if let Err(error) = probe_export_dimensions(encoder, device.as_deref(), &plan, control) {
            control.check()?;
            if encoder == H264Encoder::Libx264 {
                return Err(format!(
                    "L’encodeur CPU refuse les réglages vidéo : {error}"
                ));
            }
            if let Err(cpu_error) =
                probe_export_dimensions(H264Encoder::Libx264, None, &plan, control)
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
    }
    let temporary = TemporaryExport::create(&parent)?;
    let temp_output = temporary.mp4();
    let graph_path = temporary.0.join("filters.ffgraph");
    let grouped = batches::needed(&plan);
    let graph = if grouped {
        String::new()
    } else {
        plan.filter_graph()
    };
    let batch_audio = if grouped {
        let option = filter_graph_file_option(control)?;
        let audio = batches::prepare_audio(&plan, &temporary, option, control, || {
            progress(ExportStage::MixingAudio, 0.0);
        })?;
        Some((option, audio))
    } else {
        None
    };
    let graph_option = if graph.len() > 8_192 {
        let option = filter_graph_file_option(control)?;
        write_export_graph(&graph_path, &graph)?;
        Some(option)
    } else {
        None
    };
    let decoders = if plan.has_av1_video() {
        available_av1_fallback_decoders()
    } else {
        Vec::new()
    };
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
                    decoder,
                    attempt_encoder,
                    device.as_deref(),
                    control,
                    report,
                );
            }
            let mut command = build_ffmpeg_command(
                &plan,
                &temp_output,
                decoder,
                attempt_encoder,
                device.as_deref(),
                graph_option.map_or(GraphArgument::Inline(&graph), |option| {
                    GraphArgument::File(option, &graph_path)
                }),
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
    mut authorize: impl FnMut(&str) -> Result<(), String>,
) -> Result<(), String> {
    let used: std::collections::HashSet<_> = project
        .timeline
        .tracks
        .iter()
        .flat_map(|track| &track.clips)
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
    let _work = crate::app_updates::AppUpdates::begin_work(window.app_handle())?;
    let dimensions = match (width, height) {
        (None, None) => None,
        (Some(w), Some(h)) => Some((w, h)),
        _ => return Err("Les deux dimensions doivent être fournies.".into()),
    };
    let app = window.app_handle().clone();
    if super::media_project_path(&app, &session_id)?.as_deref() != Some(project_path.as_str()) {
        return Err("mediaPreviewDenied".into());
    }
    authorize_export_media(&project, |path| {
        super::require_media_reference(&app, &session_id, path).map(|_| ())
    })?;
    let control = app
        .state::<ExportJobs>()
        .claim(window.label(), &request_id)?;
    let reservation = ExportReservation(app);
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
            None,
            encoder.unwrap_or_default(),
            dimensions,
            quality
                .or_else(|| video_bitrate_mbps.map(|_| VideoQuality::Standard))
                .map(|quality| (quality, video_bitrate_mbps)),
            &output_options.unwrap_or_default(),
        );
        drop(reservation);
        result
    })
    .await
    .map_err(|error| format!("Le traitement d’export s’est interrompu : {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::external_process::media_tool_available;
    use std::collections::HashSet;

    include!("timeline_export_load_tests.rs");

    #[test]
    fn proxy_session_cancellation_is_isolated_from_exports_and_other_sessions() {
        let proxies = ProxyJobs::default();
        let a = Arc::new(ExportControl::default());
        let b = Arc::new(ExportControl::default());
        let export = ExportControl::default();
        proxies
            .jobs
            .lock()
            .unwrap()
            .insert("a".into(), ("first".into(), "window".into(), a.clone()));
        proxies
            .jobs
            .lock()
            .unwrap()
            .insert("b".into(), ("second".into(), "window".into(), b.clone()));
        proxies.cancel_session("first");
        assert!(a.check().is_err());
        assert!(b.check().is_ok());
        assert!(export.check().is_ok());
        proxies.cancel_owner("window");
        assert!(b.check().is_err());
    }

    #[test]
    fn project_resolution_profiles_are_explicit() {
        assert_eq!(output_dimensions("480p").unwrap(), (854, 480));
        assert_eq!(output_dimensions("1080p").unwrap(), (1920, 1080));
        assert!(output_dimensions("custom").is_err());
    }

    #[test]
    fn image_with_literal_percent_digits_can_be_imported_and_rendered() {
        if !ffmpeg_tools_available() {
            return;
        }
        let dir = TestDir::new();
        let generated = dir.0.join("generated.png");
        create_media(
            &generated,
            &["-f", "lavfi", "-i", "color=red:s=64x64", "-frames:v", "1"],
        );
        let literal = dir.0.join("literal %03d.png");
        fs::rename(&generated, &literal).unwrap();
        let media = super::super::create_media_reference(literal.to_string_lossy().into_owned())
            .expect("FFmpeg must open the selected still by its literal name");
        assert_eq!(media.media_type, MediaType::Image);

        let project_path = dir.0.join("project.amvproj");
        fs::write(&project_path, b"fixture").unwrap();
        let control = ExportControl::default();
        let (path, kind) = media_input(&media, &project_path, 1.0, &control).unwrap();
        let mut command = media_command("ffmpeg").unwrap();
        command.args(["-nostdin", "-v", "error"]);
        append_ffmpeg_inputs(
            &mut command,
            &[ExportInput {
                path,
                kind,
                source_in: 0.0,
            }],
            None,
            "30",
            false,
        );
        command.args(["-frames:v", "1", "-f", "null", "-"]);
        let args: Vec<_> = command.get_args().collect();
        assert!(
            args.windows(2)
                .any(|pair| pair == ["-pattern_type", "none"])
        );
        let output = command.output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn export_custom_dimensions_without_changing_project() {
        if !ffmpeg_tools_available() {
            return;
        }
        let dir = TestDir::new();
        let source = dir.0.join("still.png");
        create_media(
            &source,
            &["-f", "lavfi", "-i", "color=red:s=64x64", "-frames:v", "1"],
        );
        let still = media_reference(&source, "Image", MediaType::Image, None);
        let project = ProjectDocument {
            studio_direction: None,
            studio_sources: None,
            id: Uuid::new_v4().to_string(),
            name: "Dimensions".into(),
            resolution: "1080p".into(),
            fps: 30.0,
            created_at: 0,
            modified_at: 0,
            schema_version: super::super::SCHEMA_VERSION,
            media: vec![still.clone()],
            timeline: super::super::TimelineData {
                tracks: vec![fixture_track(
                    "V1",
                    MediaType::Video,
                    vec![timeline_clip(&still.id, 0, 0, 1)],
                )],
            },
        };
        let path = dir.0.join("project.amvproj");
        fs::write(&path, serde_json::to_vec(&project).unwrap()).unwrap();
        let output = dir.0.join("out.mp4");
        let result = export_controlled_with_settings(
            &project,
            &path,
            &output,
            &ExportControl::default(),
            |_, _| {},
            None,
            H264Encoder::Auto,
            Some((3840, 2160)),
            Some((VideoQuality::Maximum, Some(16.0))),
            &ExportOutputOptions::default(),
        )
        .unwrap();
        assert_eq!((result.width, result.height), (3840, 2160));
        assert_eq!(project.resolution, "1080p");
        assert!(
            export_controlled_with_settings(
                &project,
                &path,
                &dir.0.join("invalid.mp4"),
                &ExportControl::default(),
                |_, _| {},
                None,
                H264Encoder::Libx264,
                Some((3, 720)),
                None,
                &ExportOutputOptions::default(),
            )
            .is_err()
        );
    }

    #[test]
    fn export_independent_fps_and_audio_options() {
        if !ffmpeg_tools_available() {
            eprintln!("Skipping export settings integration test: FFmpeg/FFprobe unavailable");
            return;
        }
        let dir = TestDir::new();
        let still_path = dir.0.join("still.png");
        let opening_path = dir.0.join("opening.mp4");
        let tone_path = dir.0.join("tone.wav");
        create_media(
            &opening_path,
            &[
                "-f",
                "lavfi",
                "-i",
                "color=red:s=160x90:r=60",
                "-frames:v",
                "1",
                "-c:v",
                "libx264",
            ],
        );
        create_media(
            &still_path,
            &["-f", "lavfi", "-i", "color=red:s=160x90", "-frames:v", "1"],
        );
        create_media(
            &tone_path,
            &[
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=500:sample_rate=32000:duration=2",
            ],
        );
        let still = media_reference(&still_path, "Image", MediaType::Image, None);
        let tone = media_reference(&tone_path, "Ton", MediaType::Audio, Some(2.0));
        let video = media_reference(
            &opening_path,
            "Ouverture",
            MediaType::Video,
            Some(1.0 / 60.0),
        );
        let mut opening = timeline_clip(&video.id, 0, 0, 1);
        opening.duration = FrameTime {
            value: 1,
            timebase_num: 1,
            timebase_den: 60,
        };
        let project = ProjectDocument {
            studio_direction: None,
            studio_sources: None,
            id: Uuid::new_v4().to_string(),
            name: "Cadence et audio".into(),
            resolution: "480p".into(),
            fps: 30_000.0 / 1_001.0,
            created_at: 0,
            modified_at: 0,
            schema_version: super::super::SCHEMA_VERSION,
            media: vec![video, still.clone(), tone.clone()],
            timeline: super::super::TimelineData {
                tracks: vec![
                    fixture_track(
                        "V1",
                        MediaType::Video,
                        vec![opening, timeline_clip(&still.id, 15, 0, 30)],
                    ),
                    fixture_track(
                        "A1",
                        MediaType::Audio,
                        vec![timeline_clip(&tone.id, 15, 0, 45)],
                    ),
                ],
            },
        };
        let path = dir.0.join("project.amvproj");
        let original = serde_json::to_vec(&project).unwrap();
        fs::write(&path, &original).unwrap();

        for (rate, expected_rate, encoder, audio) in [
            (
                "24000/1001",
                "24000/1001",
                H264Encoder::Libx264,
                Some((128, 44_100)),
            ),
            (
                "60000/1001",
                "60000/1001",
                H264Encoder::Auto,
                Some((256, 48_000)),
            ),
            ("120", "120/1", H264Encoder::Libx264, None),
        ] {
            let output = dir.0.join(format!("{}.mp4", rate.replace('/', "-")));
            let options = ExportOutputOptions {
                frame_rate: Some(rate.into()),
                audio_enabled: Some(audio.is_some()),
                audio_bitrate_kbps: audio.map(|(bitrate, _)| bitrate),
                audio_sample_rate: audio.map(|(_, samples)| samples),
            };
            if audio.is_none() {
                let plan = build_export_plan(
                    &project,
                    &path,
                    &ExportControl::default(),
                    Some((320, 180)),
                    &options,
                )
                .unwrap();
                assert_eq!(plan.inputs.len(), 2);
                assert!(!plan.filter_graph().contains("[aout]"));
                assert!(!plan.filter_graph().contains("aresample"));
            }
            let result = export_controlled_with_settings(
                &project,
                &path,
                &output,
                &ExportControl::default(),
                |_, _| {},
                None,
                encoder,
                Some((320, 180)),
                None,
                &options,
            )
            .unwrap();
            assert!(result.duration_seconds > 2.0);
            let probe = run_ffprobe(&output).unwrap();
            let streams = probe["streams"].as_array().unwrap();
            assert_eq!(streams[0]["avg_frame_rate"], expected_rate);
            let duration: f64 = probe["format"]["duration"]
                .as_str()
                .unwrap()
                .parse()
                .unwrap();
            assert!((duration - 2.002).abs() <= 1.0 / 23.976);
            assert!(
                sample_rgb(&output, 0.0)[0] > 200,
                "opening cut lost at {expected_rate}"
            );
            assert!(sample_rgb(&output, 0.40)[0] < 15);
            assert!(sample_rgb(&output, 0.55)[0] > 200);
            assert!(sample_rgb(&output, 1.60)[0] < 15);
            if let Some((_, sample_rate)) = audio {
                assert_eq!(streams.len(), 2);
                assert_eq!(streams[1]["codec_name"], "aac");
                assert_eq!(streams[1]["sample_rate"], sample_rate.to_string());
                let decoded = decoded_audio(&output);
                assert!(tone_amplitude_at(&decoded, 0.40, 500.0) < 0.002);
                assert!(tone_amplitude_at(&decoded, 0.55, 500.0) > 0.05);
                assert!(tone_amplitude_at(&decoded, 1.85, 500.0) > 0.05);
            } else {
                assert_eq!(streams.len(), 1);
            }
            eprintln!(
                "{expected_rate} — {} — {duration:.3} s",
                result.encoder_used
            );
        }
        assert_eq!(fs::read(path).unwrap(), original);
    }

    #[test]
    fn hardware_failure_detection_excludes_media_disk_and_cancellation() {
        assert!(is_hardware_encoder_failure(
            "[h264_nvenc @ x] InitializeEncoder failed: device unavailable"
        ));
        assert!(!is_hardware_encoder_failure(
            "[h264_nvenc @ x] InitializeEncoder failed: no space left"
        ));
        assert!(!is_hardware_encoder_failure("EXPORT_CANCELLED"));
        assert!(!is_hardware_encoder_failure(
            "[h264_nvenc @ x] InitializeEncoder failed: Failed to decode frame"
        ));
    }

    #[test]
    fn decoder_and_encoder_fallbacks_work_in_both_orders() {
        let hw = "[h264_nvenc @ x] InitializeEncoder failed";
        let av1 = "Failed to decode frame";
        for errors in [[av1, hw], [hw, av1]] {
            let mut calls = Vec::new();
            let (encoder, reason) = run_bounded_fallbacks(
                H264Encoder::Nvenc,
                None,
                &["libdav1d"],
                true,
                |encoder, decoder| {
                    calls.push((encoder, decoder.map(str::to_string)));
                    match calls.len() {
                        1 => Err(errors[0].into()),
                        2 => Err(errors[1].into()),
                        _ => Ok(()),
                    }
                },
            )
            .unwrap();
            assert!(encoder == H264Encoder::Libx264);
            assert!(reason.is_some());
            assert!(calls[2].0 == H264Encoder::Libx264);
            assert_eq!(calls[2].1.as_deref(), Some("libdav1d"));
            assert_eq!(calls.len(), 3);
        }
        for error in [
            "EXPORT_CANCELLED",
            "no space left",
            "permission denied",
            "invalid data",
        ] {
            let mut count = 0;
            assert!(
                run_bounded_fallbacks(H264Encoder::Nvenc, None, &["libdav1d"], true, |_, _| {
                    count += 1;
                    Err(error.into())
                })
                .is_err()
            );
            assert_eq!(count, 1);
        }
    }

    #[test]
    fn av1_fallback_decoder_detection_prefers_dav1d_then_lists_cuvid() {
        let listing = " V....D av1 Alliance for Open Media AV1\n V....D libaom-av1 libaom AV1\n V..... av1_cuvid Nvidia CUVID AV1\n V....D libdav1d dav1d AV1\n";
        assert_eq!(
            select_av1_fallback_decoders(listing),
            vec!["libdav1d", "av1_cuvid"]
        );
        assert_eq!(
            select_av1_fallback_decoders(" V....D libaom-av1 libaom AV1\n"),
            Vec::<&str>::new()
        );
    }

    #[test]
    fn av1_recovery_only_matches_decode_failures_that_need_an_alternate_decoder() {
        assert!(is_av1_decode_failure(
            "[libaom-av1] Failed to decode frame: Bitstream not supported by this decoder"
        ));
        assert!(is_av1_decode_failure(
            "Value 23 of seq_level_idx[0] is not yet defined"
        ));
        assert!(!is_av1_decode_failure("Could not write output file"));
        assert!(!is_av1_decode_failure("Invalid project frame rate"));
    }

    #[test]
    fn fallback_decoder_is_scoped_to_av1_input_before_its_input_option() {
        let plan = ExportPlan {
            inputs: vec![
                ExportInput {
                    path: PathBuf::from("h264.mp4"),
                    kind: ExportInputKind::Video {
                        video_stream: 0,
                        audio_stream: None,
                        is_av1: false,
                    },
                    source_in: 0.0,
                },
                ExportInput {
                    path: PathBuf::from("hevc.mp4"),
                    kind: ExportInputKind::Video {
                        video_stream: 0,
                        audio_stream: None,
                        is_av1: false,
                    },
                    source_in: 0.0,
                },
                ExportInput {
                    path: PathBuf::from("voice.wav"),
                    kind: ExportInputKind::Audio { stream: 0 },
                    source_in: 0.0,
                },
                ExportInput {
                    path: PathBuf::from("shadowplay.mkv"),
                    kind: ExportInputKind::Video {
                        video_stream: 0,
                        audio_stream: Some(1),
                        is_av1: true,
                    },
                    source_in: 1.25,
                },
            ],
            clips: Vec::new(),
            width: 854,
            height: 480,
            fps_numerator: 30,
            fps_denominator: 1,
            duration: 2.0,
            video: None,
            audio: Some(AudioEncoding::default()),
        };
        let args = build_ffmpeg_command(
            &plan,
            Path::new("out.mp4"),
            Some("av1_cuvid"),
            H264Encoder::default(),
            None,
            GraphArgument::Inline(""),
        )
        .unwrap()
        .get_args()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect::<Vec<_>>();
        let h264_input = args.iter().position(|arg| arg == "h264.mp4").unwrap();
        let hevc_input = args.iter().position(|arg| arg == "hevc.mp4").unwrap();
        let wav_input = args.iter().position(|arg| arg == "voice.wav").unwrap();
        let av1_input = args.iter().position(|arg| arg == "shadowplay.mkv").unwrap();
        assert!(h264_input < hevc_input && hevc_input < wav_input && wav_input < av1_input);
        assert_eq!(
            args.iter()
                .filter(|arg| *arg == "-protocol_whitelist")
                .count(),
            plan.inputs.len()
        );
        assert_eq!(args.iter().filter(|arg| *arg == "av1_cuvid").count(), 1);
        assert_eq!(args[av1_input - 5], "-ss");
        assert_eq!(args[av1_input - 4], "1.250000000000");
        assert_eq!(args[av1_input - 3], "-c:v");
        assert_eq!(args[av1_input - 2], "av1_cuvid");
    }

    #[test]
    fn filter_graph_keeps_a_gap_black_and_fractional_rate_exact() {
        let graph = build_filter_graph(
            &[
                ExportClip {
                    playback_rate: 1.0,
                    input_index: 0,
                    kind: ExportInputKind::Video {
                        video_stream: 0,
                        audio_stream: None,
                        is_av1: false,
                    },
                    start: 0.0,
                    duration: 1.0,
                    audio_enabled: true,
                    audio_gain_db: 0.0,
                },
                ExportClip {
                    playback_rate: 1.0,
                    input_index: 1,
                    kind: ExportInputKind::Image {
                        literal_image2: false,
                    },
                    start: 1.2,
                    duration: 0.5,
                    audio_enabled: true,
                    audio_gain_db: 0.0,
                },
                ExportClip {
                    playback_rate: 1.0,
                    input_index: 2,
                    kind: ExportInputKind::Audio { stream: 0 },
                    start: 0.0,
                    duration: 2.0,
                    audio_enabled: true,
                    audio_gain_db: 0.0,
                },
            ],
            854,
            480,
            30_000,
            1_001,
            2.5,
            true,
        );
        assert!(graph.contains("r=30000/1001"));
        assert!(graph.contains("setpts=PTS+36["));
        assert!(graph.contains("color=c=black"));
        assert!(graph.contains("[clock][aud0]amix=inputs=2"));
    }

    struct TestDir(PathBuf);

    impl TestDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("amv-export-test-{}", Uuid::new_v4()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn create_media(path: &Path, args: &[&str]) {
        let output = media_command("ffmpeg")
            .unwrap()
            .args(["-hide_banner", "-loglevel", "error"])
            .args(args)
            .arg("-y")
            .arg(path)
            .output()
            .expect("FFmpeg must be installed for the export integration test");
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn ffmpeg_tools_available() -> bool {
        ["ffmpeg", "ffprobe"].into_iter().all(media_tool_available)
    }

    #[test]
    fn proxy_creates_video_and_audio_without_enlarging_source() {
        if !ffmpeg_tools_available() {
            return;
        }
        let dir = TestDir::new();
        let source = dir.0.join("source.mp4");
        create_media(
            &source,
            &[
                "-f",
                "lavfi",
                "-i",
                "color=red:s=640x360:r=30:d=1",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=1",
                "-c:v",
                "libx264",
                "-c:a",
                "aac",
                "-shortest",
            ],
        );
        let before = fs::read(&source).unwrap();
        let proxy = dir.0.join("proxy.mp4");
        generate_video_proxy(&source, &proxy, &ExportControl::default()).unwrap();
        assert_eq!(before, fs::read(&source).unwrap());
        let streams = run_ffprobe(&proxy).unwrap();
        assert!(
            streams["streams"]
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s["codec_name"] == "h264" && s["width"] == 640 && s["height"] == 360)
        );
        assert!(
            streams["streams"]
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s["codec_name"] == "aac")
        );
        assert!(sample_rgb(&proxy, 0.3)[0] > 200);
        assert!(decoded_audio(&proxy).iter().any(|value| value.abs() > 0.01));
        assert!(generate_video_proxy(&source, &proxy, &ExportControl::default()).is_err());
    }

    #[test]
    fn lighter_proxy_uses_480p_and_retains_source_timing() {
        if !ffmpeg_tools_available() {
            return;
        }
        let dir = TestDir::new();
        let source = dir.0.join("source.mp4");
        create_media(
            &source,
            &[
                "-f",
                "lavfi",
                "-i",
                "testsrc2=s=1280x720:r=30:d=1",
                "-c:v",
                "libx264",
            ],
        );
        let before = fs::read(&source).unwrap();
        let proxy = render_video_proxy(&source, &dir.0, &ExportControl::default(), 480).unwrap();
        let streams = run_ffprobe(&proxy.mp4()).unwrap();
        let video = &streams["streams"][0];
        assert_eq!(video["codec_name"], "h264");
        assert_eq!(video["height"], 480);
        assert!(video["width"].as_u64().unwrap() <= 854);
        assert_eq!(fs::read(&source).unwrap(), before);
    }

    #[test]
    fn proxy_cache_reuses_valid_files_and_protects_open_sessions() {
        if !ffmpeg_tools_available() {
            eprintln!("Skipping proxy cache integration test: FFmpeg/FFprobe unavailable");
            return;
        }
        let dir = TestDir::new();
        let root = fs::canonicalize(&dir.0).unwrap();
        let cache = root.join("cache");
        fs::create_dir(&cache).unwrap();
        let abandoned = cache.join(format!(".amv-export-{}", Uuid::new_v4()));
        fs::create_dir(&abandoned).unwrap();
        fs::write(abandoned.join("render.mp4"), b"incomplete").unwrap();
        let source = root.join("source.mp4");
        let make_source = |color| {
            let input = format!("color={color}:s=64x64:r=30:d=1");
            create_media(&source, &["-f", "lavfi", "-i", &input, "-c:v", "libx264"]);
        };
        make_source("red");
        let sessions = super::super::ProjectSessions::default();
        let register = |sessions: &super::super::ProjectSessions, id: &str| {
            sessions.sessions.lock().unwrap().insert(
                id.into(),
                super::super::ProjectSession {
                    path: root.join("test.amvproj"),
                    project_id: id.into(),
                    last_saved_content: Vec::new(),
                    proxies: HashSet::new(),
                    proxy_access: HashSet::new(),
                    media_paths: HashSet::new(),
                },
            );
        };
        register(&sessions, "first");
        register(&sessions, "second");
        let lookup = |id| {
            proxy_cache::get_or_generate(
                &sessions,
                id,
                &source,
                &cache,
                &ExportControl::default(),
                720,
            )
        };
        let first = lookup("first").unwrap();
        assert!(!abandoned.exists());
        let original = fs::read(&first).unwrap();
        let modified = fs::metadata(&first).unwrap().modified().unwrap();
        assert_eq!(lookup("second").unwrap(), first);
        let a = create_proxy_access(&sessions, "first", &first, &cache, true, |_| Ok(())).unwrap();
        let b = create_proxy_access(&sessions, "second", &first, &cache, true, |_| Ok(())).unwrap();
        assert_ne!(a, b);
        assert!(
            create_proxy_access(&sessions, "first", &first, &cache, false, |_| Ok(())).is_err()
        );
        assert!(
            create_proxy_access(&sessions, "unknown", &first, &cache, true, |_| Ok(())).is_err()
        );
        assert!(
            create_proxy_access(&sessions, "first", &source, &cache, true, |_| Ok(())).is_err()
        );
        fs::remove_file(&a).unwrap();
        assert_eq!(fs::read(&b).unwrap(), original);
        fs::remove_file(&b).unwrap();
        let reopened_alias =
            create_proxy_access(&sessions, "first", &first, &cache, true, |_| Ok(())).unwrap();
        assert_ne!(a, reopened_alias);
        fs::remove_file(reopened_alias).unwrap();
        assert_eq!(fs::metadata(&first).unwrap().modified().unwrap(), modified);
        assert!(sample_rgb(&first, 0.25)[0] > 200);
        let corrupt = vec![0; original.len()];
        fs::write(&first, &corrupt).unwrap();
        assert!(lookup("second").unwrap_err().contains("encore réservé"));
        fs::write(&first, &original).unwrap();
        make_source("blue");
        let second = lookup("second").unwrap();
        assert_ne!(first, second);
        assert!(sample_rgb(&second, 0.25)[2] > 200);
        let prune = || {
            let active = sessions.sessions.lock().unwrap();
            proxy_cache::prune(&cache, 0, 0, |p| {
                active.values().any(|session| session.proxies.contains(p))
            })
        };
        super::super::remove_project_session(&sessions, "first").unwrap();
        assert!(prune().is_err());
        assert!(first.exists() && second.exists());
        super::super::remove_project_session(&sessions, "second").unwrap();
        drop(sessions);

        let reopened = super::super::ProjectSessions::default();
        register(&reopened, "reopened");
        let lookup = |control: &ExportControl| {
            proxy_cache::get_or_generate(&reopened, "reopened", &source, &cache, control, 720)
        };
        let modified = fs::metadata(&second).unwrap().modified().unwrap();
        assert_eq!(lookup(&ExportControl::default()).unwrap(), second);
        assert_eq!(fs::metadata(&second).unwrap().modified().unwrap(), modified);
        let cancelled = ExportControl::default();
        assert!(cancelled.cancel());
        assert_eq!(lookup(&cancelled).unwrap_err(), EXPORT_CANCELLED);
        super::super::remove_project_session(&reopened, "reopened").unwrap();
        let size = fs::metadata(&second).unwrap().len() as usize;
        fs::write(&second, vec![0; size]).unwrap();
        register(&reopened, "reopened");
        assert_eq!(lookup(&ExportControl::default()).unwrap(), second);
        assert!(sample_rgb(&second, 0.25)[2] > 200);
        super::super::remove_project_session(&reopened, "reopened").unwrap();
        proxy_cache::prune(&cache, 0, 0, |_| false).unwrap();
        assert!(!first.exists() && !second.exists());
        assert!(sample_rgb(&source, 0.25)[2] > 200);
    }

    #[test]
    fn proxy_preserves_variable_frame_timestamps_and_delayed_audio() {
        if !ffmpeg_tools_available() {
            return;
        }
        let dir = TestDir::new();
        let source = dir.0.join("variable.mp4");
        create_media(
            &source,
            &[
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=320x480:rate=30:duration=2",
                "-itsoffset",
                "0.25",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=1.5",
                "-vf",
                "select='not(mod(n,2))+not(mod(n,5))'",
                "-fps_mode",
                "vfr",
                "-c:v",
                "libx264",
                "-c:a",
                "aac",
            ],
        );
        let proxy = dir.0.join("proxy.mp4");
        generate_video_proxy(&source, &proxy, &ExportControl::default()).unwrap();
        verify_proxy_timing(&source, &proxy, &ExportControl::default()).unwrap();
        for t in [0.2, 0.7, 1.3] {
            let a = sample_rgb(&source, t);
            let b = sample_rgb(&proxy, t);
            assert!(
                a.iter()
                    .zip(b)
                    .all(|(x, y)| (*x as i16 - y as i16).abs() < 40)
            );
        }
        assert!(
            decoded_audio(&proxy)
                .iter()
                .any(|sample| sample.abs() > 0.01)
        );
    }

    #[test]
    fn proxy_rotation_and_audio_timing_are_preserved() {
        if !ffmpeg_tools_available() {
            return;
        }
        let dir = TestDir::new();
        let input = dir.0.join("input.mp4");
        create_media(
            &input,
            &[
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=320x180:rate=30000/1001:duration=3",
                "-f",
                "lavfi",
                "-i",
                "aevalsrc=if(lt(mod(t\\,1)\\,0.05)\\,0.5\\,0):s=48000:d=3",
                "-c:v",
                "libx264",
                "-c:a",
                "aac",
            ],
        );
        let source = dir.0.join("rotated.mp4");
        create_media(
            &source,
            &[
                "-display_rotation",
                "90",
                "-i",
                input.to_str().unwrap(),
                "-c",
                "copy",
            ],
        );
        let proxy = dir.0.join("proxy.mp4");
        generate_video_proxy(&source, &proxy, &ExportControl::default()).unwrap();
        let started = std::time::Instant::now();
        verify_proxy_timing(&source, &proxy, &ExportControl::default()).unwrap();
        eprintln!(
            "Proxy timing validation: {:?} for 3 seconds",
            started.elapsed()
        );
        let probe = run_ffprobe(&proxy).unwrap();
        let video = probe["streams"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["codec_type"] == "video")
            .unwrap();
        assert!(video["height"].as_u64().unwrap() > video["width"].as_u64().unwrap());
        let samples = decoded_audio(&proxy);
        let source_samples = decoded_audio(&source);
        for second in [0usize, 1, 2] {
            let locate = |data: &[f32]| {
                (second * 48000..(second * 48000 + 8000).min(data.len()))
                    .find(|&i| data[i].abs() > 0.15)
                    .unwrap()
            };
            assert!(locate(&samples).abs_diff(locate(&source_samples)) < 1500);
        }
    }

    #[test]
    fn long_frame_timestamp_comparison_is_streamed() {
        if !ffmpeg_tools_available() {
            return;
        }
        let dir = TestDir::new();
        let source = dir.0.join("long.mp4");
        create_media(
            &source,
            &[
                "-f",
                "lavfi",
                "-i",
                "color=black:s=32x32:r=60:d=1500",
                "-c:v",
                "mpeg4",
                "-q:v",
                "31",
            ],
        );
        let started = std::time::Instant::now();
        compare_proxy_frame_times(&source, &source, 0.0, 0.0, &ExportControl::default()).unwrap();
        eprintln!(
            "Comparaison progressive 90 000 images : {:?}",
            started.elapsed()
        );
        assert!(!fs::read_dir(&dir.0).unwrap().any(|entry| {
            entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".amv-times-")
        }));
    }

    #[test]
    fn detection_uses_cache_and_validates_encoder_execution() {
        if !ffmpeg_tools_available() {
            return;
        }
        assert!(h264_probe(H264Encoder::Libx264, None));
        assert!(!h264_probe(
            H264Encoder::Vaapi,
            Some(Path::new("/nonexistent-amv-device"))
        ));
        let detected = detect_h264_encoders(true).unwrap();
        let cached = detect_h264_encoders(false).unwrap();
        assert_eq!(
            serde_json::to_value(detected).unwrap(),
            serde_json::to_value(cached).unwrap()
        );
    }

    #[test]
    fn h264_cpu_and_nvenc_export_synthetic_timeline() {
        if !ffmpeg_tools_available() {
            return;
        }
        let dir = TestDir::new();
        let mut plan = ExportPlan {
            inputs: vec![],
            clips: vec![],
            width: 640,
            height: 360,
            fps_numerator: 30,
            fps_denominator: 1,
            duration: 1.0,
            video: None,
            audio: Some(AudioEncoding::default()),
        };
        assert!(VideoEncoding::resolve(VideoQuality::Standard, Some(0.0), &plan).is_err());
        let standard = VideoEncoding::resolve(VideoQuality::Standard, None, &plan).unwrap();
        let maximum = VideoEncoding::resolve(VideoQuality::Maximum, None, &plan).unwrap();
        assert!(maximum.bitrate > standard.bitrate);
        for (name, encoder) in [("cpu", H264Encoder::Libx264), ("nvenc", H264Encoder::Nvenc)] {
            if encoder == H264Encoder::Nvenc && !h264_probe(encoder, None) {
                eprintln!("NVENC unavailable on this machine");
                continue;
            }
            for (mode, bitrate) in [("auto", None), ("custom", Some(2.5))] {
                plan.video =
                    Some(VideoEncoding::resolve(VideoQuality::High, bitrate, &plan).unwrap());
                let path = dir.0.join(format!("{name}-{mode}.mp4"));
                let control = ExportControl::default();
                probe_export_dimensions(encoder, None, &plan, &control).unwrap();
                let graph = GraphArgument::Inline(
                    "testsrc2=size=640x360:rate=30:duration=1[vout];sine=frequency=440:sample_rate=48000:duration=1[aout]",
                );
                let mut command =
                    build_ffmpeg_command(&plan, &path, None, encoder, None, graph).unwrap();
                run_ffmpeg_command(
                    &mut command,
                    &plan,
                    &control,
                    |_| {},
                    None::<fn(ChildStdin, &AtomicBool) -> Result<(), String>>,
                )
                .unwrap();
                verify_export(&path, &plan, &control).unwrap();
                let probe = run_ffprobe(&path).unwrap();
                let bitrate = probe["streams"][0]["bit_rate"]
                    .as_str()
                    .unwrap()
                    .parse::<u64>()
                    .unwrap();
                assert!(bitrate > 0);
                eprintln!("Verified {name} {mode} export at {bitrate} b/s");
            }
        }
    }

    fn ffmpeg_encoder_available(encoder: &str) -> bool {
        media_command("ffmpeg")
            .unwrap()
            .args(["-hide_banner", "-encoders"])
            .output()
            .is_ok_and(|output| {
                let listing = format!(
                    "{}{}",
                    String::from_utf8_lossy(&output.stdout),
                    String::from_utf8_lossy(&output.stderr)
                );
                listing
                    .lines()
                    .any(|line| line.split_whitespace().nth(1) == Some(encoder))
            })
    }

    fn ffmpeg_decoder_can_decode(decoder: &str, source: &Path) -> bool {
        let output = media_command("ffmpeg")
            .unwrap()
            .args(["-hide_banner", "-loglevel", "error", "-c:v", decoder, "-i"])
            .arg(source)
            .args(["-frames:v", "1", "-f", "null", "-"])
            .output()
            .ok();
        if let Some(output) = output {
            if !output.status.success() {
                eprintln!(
                    "{decoder} cannot decode AV1 fixture: {}",
                    String::from_utf8_lossy(&output.stderr).trim()
                );
                return false;
            }
            return true;
        }
        false
    }

    #[test]
    fn hevc_input_still_exports_without_an_av1_decoder_override() {
        if !ffmpeg_tools_available() || !ffmpeg_encoder_available("libx265") {
            eprintln!("Skipping HEVC input check: FFmpeg/libx265 unavailable");
            return;
        }
        let dir = TestDir::new();
        let source_path = dir.0.join("fixture HEVC.mp4");
        create_media(
            &source_path,
            &[
                "-f",
                "lavfi",
                "-i",
                "color=c=red:s=160x128:r=30:d=2",
                "-c:v",
                "libx265",
                "-threads",
                "1",
                "-x265-params",
                "pools=1:frame-threads=1",
                "-an",
            ],
        );
        let media = media_reference(
            &source_path,
            "fixture HEVC.mp4",
            MediaType::Video,
            Some(2.0),
        );
        let project_path = dir.0.join("fixture HEVC.amvproj");
        let project = ProjectDocument {
            studio_direction: None,
            studio_sources: None,
            id: Uuid::new_v4().to_string(),
            name: "HEVC decode regression".into(),
            resolution: "480p".into(),
            fps: 30.0,
            created_at: 1_800_000_000_000,
            modified_at: 1_800_000_000_000,
            schema_version: super::super::SCHEMA_VERSION,
            media: vec![media.clone()],
            timeline: super::super::TimelineData {
                tracks: vec![fixture_track(
                    "V1",
                    MediaType::Video,
                    vec![timeline_clip(&media.id, 0, 0, 30)],
                )],
            },
        };
        fs::write(&project_path, serde_json::to_vec(&project).unwrap()).unwrap();
        let output_path = dir.0.join("export H264 après HEVC.mp4");
        export_to_path(&project, &project_path, &output_path, |_| {}).unwrap();
        let streams = run_ffprobe(&output_path).unwrap()["streams"]
            .as_array()
            .unwrap()
            .clone();
        assert!(streams.iter().any(|stream| stream["codec_name"] == "h264"));
        assert!(streams.iter().any(|stream| stream["codec_name"] == "aac"));
        let red = sample_rgb(&output_path, 0.5);
        assert!(red[0] > red[1] + 80 && red[0] > red[2] + 80, "{red:?}");
    }

    fn project_frame(frames: i64) -> FrameTime {
        FrameTime {
            value: frames,
            timebase_num: 1_001,
            timebase_den: 30_000,
        }
    }

    fn timeline_clip(media_id: &str, start: i64, source_in: i64, duration: i64) -> TimelineClip {
        TimelineClip {
            playback_rate: None,
            locked_for_agent: None,
            id: Uuid::new_v4().to_string(),
            media_id: media_id.to_string(),
            start: project_frame(start),
            source_in: project_frame(source_in),
            duration: project_frame(duration),
            audio: None,
        }
    }

    fn media_reference(
        path: &Path,
        name: &str,
        media_type: MediaType,
        duration: Option<f64>,
    ) -> MediaReference {
        MediaReference {
            id: Uuid::new_v4().to_string(),
            path: path.to_string_lossy().into_owned(),
            name: name.to_string(),
            media_type,
            metadata: duration.map(|duration| serde_json::json!({"duration_seconds": duration})),
            missing: false,
        }
    }

    fn sample_rgb(path: &Path, time: f64) -> [u8; 3] {
        let output = media_command("ffmpeg")
            .unwrap()
            .args(["-hide_banner", "-loglevel", "error", "-ss"])
            .arg(seconds(time))
            .args(["-i"])
            .arg(path)
            .args([
                "-frames:v",
                "1",
                "-vf",
                "crop=2:2:(iw-2)/2:(ih-2)/2,scale=1:1:flags=area",
                "-f",
                "rawvideo",
                "-pix_fmt",
                "rgb24",
                "pipe:1",
            ])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(output.stdout.len() >= 3);
        [output.stdout[0], output.stdout[1], output.stdout[2]]
    }

    fn fixture_track(
        name: &str,
        kind: MediaType,
        clips: Vec<TimelineClip>,
    ) -> super::super::TimelineTrack {
        super::super::TimelineTrack {
            id: Uuid::new_v4().to_string(),
            name: name.into(),
            kind,
            audio: None,
            clips,
        }
    }

    fn decoded_audio(path: &Path) -> Vec<f32> {
        let output = media_command("ffmpeg")
            .unwrap()
            .args(["-v", "error", "-xerror", "-i"])
            .arg(path)
            .args([
                "-map", "0:a:0", "-f", "f32le", "-ac", "1", "-ar", "48000", "pipe:1",
            ])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        output
            .stdout
            .chunks_exact(4)
            .map(|bytes| f32::from_le_bytes(bytes.try_into().unwrap()))
            .collect()
    }

    fn window_at(samples: &[f32], frame: i64) -> &[f32] {
        let index = (frame as f64 * 1_001.0 / 30_000.0 * 48_000.0).round() as usize;
        &samples[index..index + 960]
    }

    fn tone_amplitude(window: &[f32], frequency: f64) -> f64 {
        let step = std::f64::consts::TAU * frequency / 48_000.0;
        let (re, im) = window
            .iter()
            .enumerate()
            .fold((0.0, 0.0), |(re, im), (index, sample)| {
                let (sin, cos) = (index as f64 * step).sin_cos();
                (re + f64::from(*sample) * cos, im + f64::from(*sample) * sin)
            });
        2.0 * re.hypot(im) / window.len() as f64
    }

    fn tone_amplitude_at(samples: &[f32], time: f64, frequency: f64) -> f64 {
        let start = (time * 48_000.0).round() as usize;
        tone_amplitude(&samples[start..start + 960], frequency)
    }

    #[test]
    #[ignore = "export réel d’un projet local via AMV_EXPORT_TEST_PROJECT / AMV_EXPORT_TEST_OUTPUT"]
    fn exports_saved_studio_project() {
        let project = PathBuf::from(std::env::var_os("AMV_EXPORT_TEST_PROJECT").unwrap());
        let output = PathBuf::from(std::env::var_os("AMV_EXPORT_TEST_OUTPUT").unwrap());
        let document = crate::load_project_from_path(&project).unwrap();
        export_to_path(&document, &project, &output, |_| {}).unwrap();
        let samples = decoded_audio(&output);
        assert!(samples.iter().any(|sample| sample.abs() > 0.05));
    }

    #[test]
    fn saved_automatic_montage_exports_large_filter_graph_and_preserves_cuts_and_audio() {
        use crate::{ProjectWriteMode, load_project_from_path, save_project_to_path};

        if !ffmpeg_tools_available() {
            eprintln!("Skipping montage export integration test: FFmpeg/FFprobe unavailable");
            return;
        }
        let dir = TestDir::new();
        let video_path = dir.0.join("source.mp4");
        let music_path = dir.0.join("music.wav");
        create_media(
            &video_path,
            &[
                "-f",
                "lavfi",
                "-i",
                "color=blue:s=160x90:r=30:d=1",
                "-f",
                "lavfi",
                "-i",
                "color=red:s=160x90:r=30:d=1",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=400:duration=2",
                "-filter_complex",
                "[0:v][1:v]concat=n=2:v=1:a=0[v]",
                "-map",
                "[v]",
                "-map",
                "2:a",
                "-c:v",
                "libx264",
                "-c:a",
                "aac",
            ],
        );
        create_media(
            &music_path,
            &["-f", "lavfi", "-i", "sine=frequency=1000:duration=9"],
        );
        let video = media_reference(&video_path, "source.mp4", MediaType::Video, Some(2.0));
        let music = media_reference(&music_path, "music.wav", MediaType::Audio, Some(9.0));
        let placements = [(0, 24, 375_000), (24, 24, 365_000)]
            .into_iter()
            .chain((0..62).map(|index| {
                (
                    48 + index * 3,
                    3,
                    if index % 2 == 0 { 0 } else { 1_100_000 },
                )
            }));
        let cuts = placements
            .map(|(start, duration, offset)| {
                let mut clip = timeline_clip(&video.id, start, 0, duration);
                clip.playback_rate = match start {
                    0 => Some(0.9),
                    24 => Some(1.1),
                    _ => None,
                };
                clip.source_in.value = offset;
                clip.source_in.timebase_num = 1;
                clip.source_in.timebase_den = 1_000_000;
                clip.audio = Some(crate::ClipAudioSettings {
                    muted: true,
                    volume_db: 0.0,
                });
                clip
            })
            .collect();
        let document = ProjectDocument {
            studio_direction: None,
            studio_sources: None,
            id: Uuid::new_v4().to_string(),
            name: "Studio IA".into(),
            resolution: "480p".into(),
            fps: 29.97,
            created_at: 1_800_000_000_000,
            modified_at: 1_800_000_000_000,
            schema_version: crate::SCHEMA_VERSION,
            timeline: crate::TimelineData {
                tracks: vec![
                    fixture_track("V1", MediaType::Video, cuts),
                    fixture_track(
                        "A1",
                        MediaType::Audio,
                        vec![timeline_clip(&music.id, 0, 0, 234)],
                    ),
                ],
            },
            media: vec![video, music],
        };
        let project_path = dir.0.join("montage.amvproj");
        save_project_to_path(&document, &project_path, ProjectWriteMode::CreateNew).unwrap();
        let reopened = load_project_from_path(&project_path).unwrap();
        assert_eq!(
            reopened.timeline.tracks[0].clips[0].playback_rate,
            Some(0.9)
        );
        assert_eq!(
            reopened.timeline.tracks[0].clips[1].playback_rate,
            Some(1.1)
        );
        let control = ExportControl::default();
        let plan = build_export_plan(
            &reopened,
            &project_path,
            &control,
            None,
            &ExportOutputOptions::default(),
        )
        .unwrap();
        assert!(batches::needed(&plan));
        let mp4 = dir.0.join("montage.mp4");
        export_to_path(&reopened, &project_path, &mp4, |_| {}).unwrap();
        // The slow clip reaches the source cut later, and the fast clip earlier.
        assert!(sample_rgb(&mp4, 0.625)[2] > 200 && sample_rgb(&mp4, 0.73)[0] > 200);
        assert!(sample_rgb(&mp4, 1.31)[2] > 200 && sample_rgb(&mp4, 1.4)[0] > 200);
        let audio = decoded_audio(&mp4);
        for time in [0.2, 0.7, 0.9, 1.4, 7.7] {
            assert!(tone_amplitude_at(&audio, time, 1000.0) > 0.03);
            assert!(tone_amplitude_at(&audio, time, 400.0) < 0.005);
        }
        let [red, _, _] = sample_rgb(&mp4, 7.73);
        assert!(red > 200);
        assert!(fs::read_dir(&dir.0).unwrap().all(|entry| {
            !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".amv-export-")
        }));
    }

    #[test]
    fn embedded_video_audio_renders_trim_overlap_and_silence_at_fractional_fps() {
        if !ffmpeg_tools_available() {
            eprintln!("Skipping audio signal integration test: FFmpeg/FFprobe unavailable");
            return;
        }
        let dir = TestDir::new();
        let lower_path = dir.0.join("video with two tones.mp4");
        let upper_path = dir.0.join("video with delayed sound.mp4");
        let silent_path = dir.0.join("video without audio.mp4");
        let music_path = dir.0.join("music.wav");

        create_media(
            &lower_path,
            &[
                "-f",
                "lavfi",
                "-i",
                "color=blue:s=160x90:r=30000/1001:d=3",
                "-f",
                "lavfi",
                "-i",
                "aevalsrc=0.12*sin(2*PI*t*if(lt(t\\,1)\\,250\\,500)):s=44100:d=3",
                "-f",
                "lavfi",
                "-i",
                "aevalsrc=0.12*sin(2*PI*t*1250):s=44100:d=3",
                "-map",
                "0:v",
                "-map",
                "2:a",
                "-map",
                "1:a",
                "-disposition:a:0",
                "0",
                "-disposition:a:1",
                "default",
                "-c:v",
                "libx264",
                "-c:a",
                "aac",
            ],
        );
        create_media(
            &upper_path,
            &[
                "-f",
                "lavfi",
                "-i",
                "color=red:s=160x90:r=30000/1001:d=3",
                "-itsoffset",
                "0.300",
                "-f",
                "lavfi",
                "-i",
                "aevalsrc=0.12*sin(2*PI*t*750):s=32000:d=1.5",
                "-c:v",
                "libx264",
                "-c:a",
                "aac",
            ],
        );
        create_media(
            &silent_path,
            &[
                "-f",
                "lavfi",
                "-i",
                "color=yellow:s=160x90:r=30000/1001:d=3",
                "-c:v",
                "libx264",
            ],
        );
        create_media(
            &music_path,
            &[
                "-f",
                "lavfi",
                "-i",
                "aevalsrc=0.12*sin(2*PI*t*1000):s=48000:d=3",
                "-c:a",
                "pcm_s16le",
            ],
        );
        let lower = media_reference(&lower_path, "V3", MediaType::Video, None);
        let upper = media_reference(&upper_path, "V1", MediaType::Video, None);
        let silent = media_reference(&silent_path, "V2", MediaType::Video, None);
        let music = media_reference(&music_path, "A1", MediaType::Audio, None);
        let mut document = ProjectDocument {
            studio_direction: None,
            studio_sources: None,
            id: Uuid::new_v4().to_string(),
            name: "Audio export fixture".into(),
            resolution: "480p".into(),
            fps: 29.97,
            created_at: 1_800_000_000_000,
            modified_at: 1_800_000_000_000,
            schema_version: super::super::SCHEMA_VERSION,
            media: vec![lower.clone(), upper.clone(), silent.clone(), music.clone()],
            timeline: super::super::TimelineData {
                tracks: vec![
                    fixture_track("V1", MediaType::Video, vec![]),
                    fixture_track(
                        "V2",
                        MediaType::Video,
                        vec![timeline_clip(&silent.id, 70, 0, 15)],
                    ),
                    fixture_track(
                        "V3",
                        MediaType::Video,
                        vec![
                            timeline_clip(&lower.id, 10, 30, 15),
                            timeline_clip(&lower.id, 25, 45, 15),
                        ],
                    ),
                ],
            },
        };
        let project_path = dir.0.join("fixture.amvproj");
        let render = |project: &ProjectDocument, name| {
            fs::write(&project_path, serde_json::to_vec(project).unwrap()).unwrap();
            let path = dir.0.join(name);
            let result = export_to_path(project, &project_path, &path, |_| {}).unwrap();
            let probe = run_ffprobe(&path).unwrap();
            for stream in probe["streams"].as_array().unwrap() {
                let duration: f64 = stream["duration"].as_str().unwrap().parse().unwrap();
                assert!(
                    (duration - result.duration_seconds).abs() < 0.002,
                    "{stream}"
                );
            }
            let decode = media_command("ffmpeg")
                .unwrap()
                .args(["-v", "error", "-xerror", "-i"])
                .arg(&path)
                .args(["-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-"])
                .output()
                .unwrap();
            assert!(
                decode.status.success(),
                "{}",
                String::from_utf8_lossy(&decode.stderr)
            );
            (decoded_audio(&path), path)
        };
        let check = |samples: &[f32], frame, expected: &[u32]| {
            let window = window_at(samples, frame);
            for frequency in [250, 500, 750, 1000, 1250] {
                let amplitude = tone_amplitude(window, f64::from(frequency));
                if expected.contains(&frequency) {
                    assert!(
                        (0.08..0.16).contains(&amplitude),
                        "frame {frame}, {frequency} Hz: expected one contribution, amplitude {amplitude:.4}"
                    );
                } else {
                    assert!(
                        amplitude < 0.008,
                        "frame {frame}, unexpected {frequency} Hz: {amplitude:.4}"
                    );
                }
            }
            if expected.is_empty() {
                assert!(
                    window.iter().all(|sample| sample.abs() < 0.012),
                    "expected silence at frame {frame}"
                );
            }
        };

        let (video_only, _) = render(&document, "V3 without A1.mp4");
        for (frame, tones) in [
            (9, &[][..]),
            (11, &[500][..]),
            (24, &[500]),
            (26, &[500]),
            (39, &[500]),
            (41, &[]),
            (75, &[]),
        ] {
            check(&video_only, frame, tones);
        }
        document.timeline.tracks[2].clips[1].audio = Some(super::super::ClipAudioSettings {
            muted: true,
            ..Default::default()
        });
        let (second_video_muted, second_video_muted_path) =
            render(&document, "only second video clip muted.mp4");
        check(&second_video_muted, 24, &[500]);
        check(&second_video_muted, 26, &[]);
        let second_clip_frame = sample_rgb(&second_video_muted_path, 26.0 * 1_001.0 / 30_000.0);
        assert!(
            second_clip_frame[2] > 200,
            "clip mute must preserve its video image: {second_clip_frame:?}"
        );

        document.timeline.tracks[2].clips[1].audio = Some(super::super::ClipAudioSettings {
            volume_db: -6.0,
            ..Default::default()
        });
        let (second_video_attenuated, _) =
            render(&document, "only second video clip attenuated.mp4");
        let first_clip_amplitude = tone_amplitude(window_at(&second_video_attenuated, 24), 500.0);
        let second_clip_amplitude = tone_amplitude(window_at(&second_video_attenuated, 26), 500.0);
        assert!(
            (0.08..0.16).contains(&first_clip_amplitude),
            "the first clip should retain neutral gain: {first_clip_amplitude:.4}"
        );
        assert!(
            (0.035..0.09).contains(&second_clip_amplitude),
            "only the second clip should be attenuated: {second_clip_amplitude:.4}"
        );
        document.timeline.tracks[2].clips[1].audio = None;

        document.timeline.tracks[2].audio = Some(super::super::TrackAudioSettings {
            muted: true,
            ..Default::default()
        });
        let (muted_video, muted_video_path) = render(&document, "muted video track.mp4");
        assert!(
            muted_video.iter().all(|sample| sample.abs() < 0.002),
            "muted video track must export silence"
        );
        let muted_video_frame = sample_rgb(&muted_video_path, 11.0 * 1_001.0 / 30_000.0);
        assert!(
            muted_video_frame[2] > 200,
            "muting a video track must preserve its blue video image: {muted_video_frame:?}"
        );
        document.timeline.tracks[2].audio = None;
        document.timeline.tracks[0].clips.extend([
            timeline_clip(&upper.id, 20, 0, 35),
            timeline_clip(&upper.id, 85, 62, 15),
        ]);
        document.timeline.tracks.push(fixture_track(
            "A1",
            MediaType::Audio,
            vec![timeline_clip(&music.id, 33, 0, 30)],
        ));
        let (mixed, path) = render(&document, "mixed tracks.mp4");
        for (frame, tones) in [
            (9, &[][..]),
            (11, &[500][..]),
            (27, &[500]),
            (31, &[500, 750]),
            (34, &[500, 750, 1000]),
            (39, &[500, 750, 1000]),
            (41, &[750, 1000]),
            (54, &[750, 1000]),
            (56, &[1000]),
            (62, &[1000]),
            (64, &[]),
            (75, &[]),
            (90, &[]),
        ] {
            check(&mixed, frame, tones);
        }

        document.timeline.tracks[3].audio = Some(super::super::TrackAudioSettings {
            muted: true,
            ..Default::default()
        });
        let (muted_explicit, _) = render(&document, "muted explicit audio.mp4");
        check(&muted_explicit, 34, &[500, 750]);

        document.timeline.tracks[3].audio = Some(super::super::TrackAudioSettings {
            solo: true,
            ..Default::default()
        });
        let (solo_explicit, _) = render(&document, "solo explicit audio.mp4");
        check(&solo_explicit, 11, &[]);
        check(&solo_explicit, 34, &[1000]);

        document.timeline.tracks[0].audio = Some(super::super::TrackAudioSettings {
            solo: true,
            ..Default::default()
        });
        let (multiple_solos, _) = render(&document, "multiple solo tracks.mp4");
        check(&multiple_solos, 34, &[750, 1000]);

        document.timeline.tracks[3]
            .audio
            .as_mut()
            .unwrap()
            .volume_db = -6.0;
        let (attenuated_explicit, _) = render(&document, "attenuated explicit audio.mp4");
        let attenuated_amplitude = tone_amplitude(window_at(&attenuated_explicit, 34), 1000.0);
        assert!(
            (0.035..0.09).contains(&attenuated_amplitude),
            "-6 dB explicit track should be approximately half amplitude, got {attenuated_amplitude:.4}"
        );
        assert!(
            (0.08..0.16).contains(&tone_amplitude(window_at(&attenuated_explicit, 34), 750.0)),
            "attenuating A1 must leave the solo V1 signal unchanged"
        );

        document.timeline.tracks[3].clips[0].audio = Some(super::super::ClipAudioSettings {
            volume_db: -6.0,
            ..Default::default()
        });
        let (combined_track_and_clip_gain, _) =
            render(&document, "combined track and clip gain.mp4");
        let combined_gain_amplitude =
            tone_amplitude(window_at(&combined_track_and_clip_gain, 34), 1000.0);
        assert!(
            (0.018..0.05).contains(&combined_gain_amplitude),
            "track and clip gains should add in dB: {combined_gain_amplitude:.4}"
        );
        assert!((0.08..0.16).contains(&tone_amplitude(
            window_at(&combined_track_and_clip_gain, 34),
            750.0
        )));

        document.timeline.tracks[3].clips[0].audio = Some(super::super::ClipAudioSettings {
            muted: true,
            ..Default::default()
        });
        let (solo_with_one_clip_muted, _) = render(&document, "solo track with one clip muted.mp4");
        check(&solo_with_one_clip_muted, 34, &[750]);
        document.timeline.tracks[3].clips[0].audio = None;
        document.timeline.tracks[0].audio = None;
        document.timeline.tracks[3].audio = None;

        document.timeline.tracks[0].audio = Some(super::super::TrackAudioSettings {
            solo: true,
            ..Default::default()
        });
        let (solo_video, _) = render(&document, "solo video track.mp4");
        check(&solo_video, 11, &[]);
        check(&solo_video, 34, &[750]);
        document.timeline.tracks[0]
            .audio
            .as_mut()
            .unwrap()
            .volume_db = -6.0;
        let (lowered_solo, _) = render(&document, "lowered solo track.mp4");
        let lowered_amplitude = tone_amplitude(window_at(&lowered_solo, 34), 750.0);
        assert!(
            (0.035..0.09).contains(&lowered_amplitude),
            "-6 dB track should be approximately half amplitude, got {lowered_amplitude:.4}"
        );
        document.timeline.tracks[0].audio.as_mut().unwrap().muted = true;
        let (muted_solo, _) = render(&document, "muted solo override.mp4");
        assert!(
            muted_solo.iter().all(|sample| sample.abs() < 0.002),
            "mute must override solo"
        );
        document.timeline.tracks[0].audio = None;
        let at_frame = |frame: f64| sample_rgb(&path, (frame - 0.1) * 1_001.0 / 30_000.0);
        assert!(at_frame(19.0)[2] > 200);
        assert!(at_frame(20.0)[0] > 200);
        assert!(at_frame(54.0)[0] > 200);
        assert!(at_frame(55.0).iter().all(|channel| *channel < 40));
        assert!(at_frame(90.0)[0] > 200);

        document.timeline.tracks[0].clips.clear();
        document.timeline.tracks[2].clips.clear();
        document.timeline.tracks.pop();
        let (silent, _) = render(&document, "silent video.mp4");
        assert!(silent.iter().all(|sample| sample.abs() < 0.002));
    }

    #[test]
    fn export_authorizes_referenced_media_with_the_same_id_matching_as_the_plan() {
        let dir = TestDir::new();
        let mut used = media_reference(
            &dir.0.join("used.mp4"),
            "used.mp4",
            MediaType::Video,
            Some(1.0),
        );
        used.id = "ab000000-0000-4000-8000-000000000001".into();
        let unused = media_reference(
            &dir.0.join("unused.mp4"),
            "unused.mp4",
            MediaType::Video,
            Some(1.0),
        );
        let mut document = super::super::new_project_document(super::super::CreateRequest {
            name: "Export authorization".into(),
            resolution: "480p".into(),
            fps: 30.0,
        })
        .unwrap();
        document.media = vec![unused, used.clone()];
        document.timeline.tracks.push(super::super::TimelineTrack {
            id: "v1".into(),
            name: "V1".into(),
            kind: MediaType::Video,
            audio: None,
            clips: vec![timeline_clip(&used.id.to_ascii_uppercase(), 0, 0, 15)],
        });
        validate_document(&document).unwrap();
        assert_eq!(
            authorize_export_media(&document, |_| Err("mediaPreviewDenied".into())),
            Err("mediaPreviewDenied".into())
        );
        let mut paths = Vec::new();
        authorize_export_media(&document, |path| {
            paths.push(path.to_owned());
            Ok(())
        })
        .unwrap();
        assert_eq!(paths, [used.path]);
    }

    #[test]
    fn missing_timeline_media_is_rejected_before_an_output_file_is_created() {
        let dir = TestDir::new();
        let missing_path = dir.0.join("missing.mp4");
        let media = media_reference(&missing_path, "missing.mp4", MediaType::Video, Some(1.0));
        let document = ProjectDocument {
            studio_direction: None,
            studio_sources: None,
            id: Uuid::new_v4().to_string(),
            name: "Missing media fixture".into(),
            resolution: "480p".into(),
            fps: 30.0,
            created_at: 1_800_000_000_000,
            modified_at: 1_800_000_000_000,
            schema_version: super::super::SCHEMA_VERSION,
            media: vec![media.clone()],
            timeline: super::super::TimelineData {
                tracks: vec![super::super::TimelineTrack {
                    id: Uuid::new_v4().to_string(),
                    name: "V1".into(),
                    kind: MediaType::Video,
                    audio: None,
                    clips: vec![timeline_clip(&media.id, 0, 0, 15)],
                }],
            },
        };
        let project_path = dir.0.join("missing.amvproj");
        fs::write(&project_path, serde_json::to_vec(&document).unwrap()).unwrap();
        let original_project = fs::read(&project_path).unwrap();
        let output_path = dir.0.join("missing-export.mp4");

        let error = export_to_path(&document, &project_path, &output_path, |_| {}).unwrap_err();

        assert!(error.contains("introuvable") || error.contains("manquant"));
        assert!(!output_path.exists());
        assert_eq!(fs::read(&project_path).unwrap(), original_project);
    }

    #[test]
    fn ffmpeg_decode_failure_does_not_publish_or_leave_a_temporary_mp4() {
        if !ffmpeg_tools_available() {
            eprintln!("Skipping export failure integration test: FFmpeg/FFprobe unavailable");
            return;
        }
        let dir = TestDir::new();
        let image_path = dir.0.join("invalid.png");
        fs::write(&image_path, b"not a PNG").unwrap();
        let image = media_reference(&image_path, "invalid.png", MediaType::Image, None);
        let mut document = ProjectDocument {
            studio_direction: None,
            studio_sources: None,
            id: Uuid::new_v4().to_string(),
            name: "Invalid image fixture".into(),
            resolution: "480p".into(),
            fps: 29.97,
            created_at: 1_800_000_000_000,
            modified_at: 1_800_000_000_000,
            schema_version: super::super::SCHEMA_VERSION,
            timeline: super::super::TimelineData {
                tracks: vec![fixture_track(
                    "V1",
                    MediaType::Video,
                    vec![timeline_clip(&image.id, 0, 0, 15)],
                )],
            },
            media: vec![image],
        };
        let project_path = dir.0.join("invalid.amvproj");
        fs::write(&project_path, serde_json::to_vec(&document).unwrap()).unwrap();
        let output_path = dir.0.join("invalid-export.mp4");
        for count in [1, 17] {
            document.timeline.tracks[0].clips = (0..count)
                .map(|index| timeline_clip(&document.media[0].id, index * 15, 0, 15))
                .collect();
            let error = export_to_path(&document, &project_path, &output_path, |_| {}).unwrap_err();
            assert!(error.contains("FFmpeg a échoué"), "{error}");
            assert_eq!(
                fs::read_dir(&dir.0).unwrap().count(),
                2,
                "only inputs may remain"
            );
        }
    }

    #[test]
    fn end_to_end_export_keeps_trim_gaps_stills_audio_and_fractional_fps() {
        if !ffmpeg_tools_available() {
            eprintln!("Skipping FFmpeg export integration test: FFmpeg/FFprobe unavailable");
            return;
        }

        let dir = TestDir::new();
        let video_path = dir.0.join("blue.mp4");
        let image_green_path = dir.0.join("green.png");
        let image_red_path = dir.0.join("red.png");
        let audio_path = dir.0.join("tone.wav");
        create_media(
            &video_path,
            &[
                "-f",
                "lavfi",
                "-i",
                "color=c=blue:s=160x90:r=30:d=1",
                "-f",
                "lavfi",
                "-i",
                "color=c=yellow:s=160x90:r=30:d=1",
                "-filter_complex",
                "[0:v][1:v]concat=n=2:v=1:a=0[v]",
                "-map",
                "[v]",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
            ],
        );
        create_media(
            &image_green_path,
            &[
                "-f",
                "lavfi",
                "-i",
                "color=c=lime:s=160x120",
                "-frames:v",
                "1",
            ],
        );
        create_media(
            &image_red_path,
            &[
                "-f",
                "lavfi",
                "-i",
                "color=c=red:s=160x120",
                "-frames:v",
                "1",
            ],
        );
        create_media(
            &audio_path,
            &[
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=880:sample_rate=48000:duration=4",
                "-c:a",
                "pcm_s16le",
            ],
        );

        let video = media_reference(&video_path, "blue.mp4", MediaType::Video, Some(2.0));
        let green = media_reference(&image_green_path, "green.png", MediaType::Image, None);
        let red = media_reference(&image_red_path, "red.png", MediaType::Image, None);
        let audio = media_reference(&audio_path, "tone.wav", MediaType::Audio, Some(4.0));
        let visual_track = super::super::TimelineTrack {
            id: Uuid::new_v4().to_string(),
            name: "V1".into(),
            kind: MediaType::Video,
            audio: None,
            clips: vec![
                timeline_clip(&video.id, 0, 33, 24),
                timeline_clip(&green.id, 33, 0, 1),
                timeline_clip(&red.id, 34, 0, 1),
                timeline_clip(&green.id, 36, 0, 15),
                timeline_clip(&red.id, 60, 0, 15),
            ],
        };
        let overlay_track = super::super::TimelineTrack {
            id: Uuid::new_v4().to_string(),
            name: "V2".into(),
            kind: MediaType::Video,
            audio: None,
            clips: vec![timeline_clip(&red.id, 42, 0, 6)],
        };
        let audio_track = super::super::TimelineTrack {
            id: Uuid::new_v4().to_string(),
            name: "A1".into(),
            kind: MediaType::Audio,
            audio: None,
            clips: vec![timeline_clip(&audio.id, 0, 6, 84)],
        };
        let document = ProjectDocument {
            studio_direction: None,
            studio_sources: None,
            id: Uuid::new_v4().to_string(),
            name: "Export MVP fixture".into(),
            resolution: "480p".into(),
            fps: 29.97,
            created_at: 1_800_000_000_000,
            modified_at: 1_800_000_000_000,
            schema_version: super::super::SCHEMA_VERSION,
            media: vec![video, green, red, audio],
            timeline: super::super::TimelineData {
                tracks: vec![visual_track, overlay_track, audio_track],
            },
        };
        let project_path = dir.0.join("fixture.amvproj");
        fs::write(&project_path, serde_json::to_vec(&document).unwrap()).unwrap();
        let original_project = fs::read(&project_path).unwrap();
        let output_path = dir.0.join("fixture.mp4");
        let result = export_to_path(&document, &project_path, &output_path, |_| {}).unwrap();

        assert_eq!((result.width, result.height), (854, 480));
        assert_eq!(
            (result.fps_numerator, result.fps_denominator),
            (30_000, 1_001)
        );
        assert!(output_path.is_file());
        assert_eq!(fs::read(&project_path).unwrap(), original_project);
        let original_output = fs::read(&output_path).unwrap();
        let refused = export_to_path(&document, &project_path, &output_path, |_| {});
        assert!(refused.unwrap_err().contains("existe déjà"));
        assert_eq!(fs::read(&output_path).unwrap(), original_output);
        let probe = run_ffprobe(&output_path).unwrap();
        let streams = probe["streams"].as_array().unwrap();
        assert!(streams.iter().any(|stream| stream["codec_name"] == "h264"));
        assert!(streams.iter().any(|stream| stream["codec_name"] == "aac"));
        assert!((result.duration_seconds - 84.0 * 1_001.0 / 30_000.0).abs() < 1e-8);

        let trimmed_video = sample_rgb(&output_path, 5.0 * 1_001.0 / 30_000.0);
        let frame_duration = 1_001.0 / 30_000.0;
        let short_green = sample_rgb(&output_path, 32.5 * frame_duration).map(i16::from);
        let short_red = sample_rgb(&output_path, 33.5 * frame_duration).map(i16::from);
        let black_gap = sample_rgb(&output_path, 34.5 * frame_duration);
        let green = sample_rgb(&output_path, 42.0 * 1_001.0 / 30_000.0).map(i16::from);
        let second_gap = sample_rgb(&output_path, 54.0 * 1_001.0 / 30_000.0);
        let red = sample_rgb(&output_path, 66.0 * 1_001.0 / 30_000.0).map(i16::from);
        assert!(
            trimmed_video[0] > 80 && trimmed_video[1] > 80 && trimmed_video[2] < 60,
            "expected yellow from the trimmed source interval, got: {trimmed_video:?}"
        );
        assert!(
            short_green[1] > short_green[0] + 40 && short_green[1] > short_green[2] + 20,
            "one-frame green cut missing at frame 33: {short_green:?}"
        );
        assert!(
            short_red[0] > short_red[1] + 40 && short_red[0] > short_red[2] + 40,
            "one-frame red cut missing at frame 34: {short_red:?}"
        );
        assert!(
            black_gap.iter().all(|channel| *channel < 40),
            "gap should be black: {black_gap:?}"
        );
        assert!(
            green[1] > green[0] + 40 && green[1] > green[2] + 20,
            "unexpected first still: {green:?}"
        );
        assert!(
            second_gap.iter().all(|channel| *channel < 40),
            "gap should be black: {second_gap:?}"
        );
        assert!(
            red[0] > red[1] + 40 && red[0] > red[2] + 40,
            "unexpected second still: {red:?}"
        );

        if let Ok(retained_path) = std::env::var("AMV_EXPORT_E2E_OUTPUT") {
            let retained_path = PathBuf::from(retained_path);
            let mut retained = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&retained_path)
                .expect("the requested retained MP4 path must be new and writable");
            let mut source = fs::File::open(&output_path).unwrap();
            std::io::copy(&mut source, &mut retained).unwrap();
            eprintln!(
                "Verified AMV export test MP4 retained at {}",
                retained_path.display()
            );
        }
    }

    #[test]
    fn av1_export_preserves_full_right_left_and_combined_trim_with_embedded_audio() {
        if !ffmpeg_tools_available() || !ffmpeg_encoder_available("libaom-av1") {
            eprintln!("Skipping AV1 export integration test: AV1 encoder unavailable");
            return;
        }

        let dir = TestDir::new();
        let source_path = dir.0.join("source AV1 avec audio.mp4");
        create_media(
            &source_path,
            &[
                "-f",
                "lavfi",
                "-i",
                "color=c=blue:s=160x128:r=30:d=2",
                "-f",
                "lavfi",
                "-i",
                "color=c=yellow:s=160x128:r=30:d=2",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:sample_rate=48000:duration=2",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=880:sample_rate=48000:duration=2",
                "-filter_complex",
                "[0:v][1:v]concat=n=2:v=1:a=0[v];[2:a][3:a]concat=n=2:v=0:a=1[a]",
                "-map",
                "[v]",
                "-map",
                "[a]",
                "-c:v",
                "libaom-av1",
                "-cpu-used",
                "8",
                "-crf",
                "35",
                "-b:v",
                "0",
                "-g",
                "60",
                "-c:a",
                "aac",
                "-b:a",
                "128k",
                "-shortest",
            ],
        );
        let source = media_reference(
            &source_path,
            "source AV1 avec audio.mp4",
            MediaType::Video,
            Some(4.0),
        );
        let project_path = dir.0.join("fixture AV1.amvproj");
        let mut document = ProjectDocument {
            studio_direction: None,
            studio_sources: None,
            id: Uuid::new_v4().to_string(),
            name: "AV1 trims".into(),
            resolution: "480p".into(),
            fps: 30.0,
            created_at: 1_800_000_000_000,
            modified_at: 1_800_000_000_000,
            schema_version: super::super::SCHEMA_VERSION,
            media: vec![source.clone()],
            timeline: super::super::TimelineData {
                tracks: vec![fixture_track("V1", MediaType::Video, Vec::new())],
            },
        };
        fs::write(&project_path, serde_json::to_vec(&document).unwrap()).unwrap();

        let frame_30 = |value| FrameTime {
            value,
            timebase_num: 1,
            timebase_den: 30,
        };
        let cases: [(&str, i64, i64, f64, &[(f64, bool)], &[(f64, f64)]); 4] = [
            (
                "full",
                0,
                120,
                4.0,
                &[(0.5, false), (2.5, true)],
                &[(0.5, 440.0), (2.5, 880.0)],
            ),
            (
                "right-trim",
                0,
                90,
                3.0,
                &[(0.5, false), (2.5, true)],
                &[(0.5, 440.0), (2.5, 880.0)],
            ),
            (
                "left-trim-non-keyframe",
                75,
                45,
                1.5,
                &[(0.1, true)],
                &[(0.1, 880.0)],
            ),
            (
                "both-trims",
                45,
                60,
                2.0,
                &[(0.25, false), (0.75, true)],
                &[(0.25, 440.0), (0.75, 880.0)],
            ),
        ];

        for (name, source_in, clip_duration, expected_duration, visual_checks, audio_checks) in
            cases
        {
            document.timeline.tracks[0].clips = vec![TimelineClip {
                playback_rate: None,
                locked_for_agent: None,
                id: Uuid::new_v4().to_string(),
                media_id: source.id.clone(),
                start: frame_30(0),
                source_in: frame_30(source_in),
                duration: frame_30(clip_duration),
                audio: None,
            }];
            let output_path = dir.0.join(format!("{name}.mp4"));
            let result = export_to_path(&document, &project_path, &output_path, |_| {}).unwrap();
            assert!((result.duration_seconds - expected_duration).abs() < 1.0 / 30.0);
            let probe = run_ffprobe(&output_path).unwrap();
            let streams = probe["streams"].as_array().unwrap();
            assert!(streams.iter().any(|stream| stream["codec_name"] == "h264"));
            assert!(streams.iter().any(|stream| stream["codec_name"] == "aac"));

            for (time, yellow) in visual_checks {
                let rgb = sample_rgb(&output_path, *time);
                if *yellow {
                    assert!(
                        rgb[0] > 140 && rgb[1] > 130 && rgb[2] < 90,
                        "{name} at {time}s expected yellow, got {rgb:?}"
                    );
                } else {
                    assert!(
                        rgb[2] > 140 && rgb[0] < 90 && rgb[1] < 100,
                        "{name} at {time}s expected blue, got {rgb:?}"
                    );
                }
            }

            let samples = decoded_audio(&output_path);
            for (time, frequency) in audio_checks {
                let amplitude = tone_amplitude_at(&samples, *time, *frequency);
                assert!(
                    amplitude > 0.02,
                    "{name} at {time}s expected {frequency}Hz audio, amplitude was {amplitude}"
                );
            }
        }

        // Exercise the alternate hardware decoder path where the runner has a
        // usable CUVID device. Generic CI machines can still run the software
        // AV1 tests above without requiring NVIDIA hardware.
        if available_decoder_listing()
            .is_some_and(|listing| decoder_listing_contains(&listing, "av1_cuvid"))
            && ffmpeg_decoder_can_decode("av1_cuvid", &source_path)
        {
            eprintln!("Running CUVID AV1 trimmed-export integration check");
            document.timeline.tracks[0].clips = vec![TimelineClip {
                playback_rate: None,
                locked_for_agent: None,
                id: Uuid::new_v4().to_string(),
                media_id: source.id.clone(),
                start: frame_30(0),
                source_in: frame_30(75),
                duration: frame_30(45),
                audio: None,
            }];
            let output_path = dir.0.join("cuvid trim source AV1.mp4");
            let result = export_controlled_with_decoder(
                &document,
                &project_path,
                &output_path,
                &ExportControl::default(),
                |_| {},
                Some("av1_cuvid"),
                H264Encoder::default(),
            )
            .unwrap();
            assert!((result.duration_seconds - 1.5).abs() < 1.0 / 30.0);
            let streams = run_ffprobe(&output_path).unwrap()["streams"]
                .as_array()
                .unwrap()
                .clone();
            assert!(streams.iter().any(|stream| stream["codec_name"] == "h264"));
            assert!(streams.iter().any(|stream| stream["codec_name"] == "aac"));
            let rgb = sample_rgb(&output_path, 0.1);
            assert!(rgb[0] > 140 && rgb[1] > 130 && rgb[2] < 90, "{rgb:?}");
            let samples = decoded_audio(&output_path);
            assert!(tone_amplitude_at(&samples, 0.1, 880.0) > 0.02);
        } else {
            eprintln!("Skipping CUVID integration check: decoder/device unavailable");
        }
    }

    #[test]
    fn cancellation_before_claim_is_idempotent_and_scoped_to_its_window() {
        let jobs = ExportJobs::default();
        jobs.prepare("main", "first").unwrap();
        assert!(jobs.prepare("main", "second").is_err());
        assert!(!jobs.cancel_request("other", "first", true));
        assert!(jobs.cancel_request("main", "first", false));
        assert!(jobs.cancel_request("main", "first", false));
        let control = jobs.claim("main", "first").unwrap();
        assert_eq!(control.check().unwrap_err(), EXPORT_CANCELLED);
        assert!(jobs.claim("main", "first").is_err());

        let unclaimed = ExportJobs::default();
        unclaimed.prepare("main", "first").unwrap();
        assert!(unclaimed.cancel_request("main", "first", true));
        unclaimed.prepare("main", "second").unwrap();
        let running = unclaimed.claim("main", "second").unwrap();
        unclaimed.cancel_owner("main");
        assert_eq!(running.check().unwrap_err(), EXPORT_CANCELLED);
    }

    #[test]
    fn cancellation_and_publication_have_only_two_outcomes() {
        for _ in 0..8 {
            let dir = TestDir::new();
            let temporary = TemporaryExport::create(&dir.0).unwrap();
            let temp = temporary.mp4();
            let output = dir.0.join("result.mp4");
            fs::write(&temp, b"complete").unwrap();
            let control = ExportControl::default();
            let start = std::sync::Barrier::new(2);
            let (cancelled, published) = std::thread::scope(|scope| {
                let cancel = scope.spawn(|| {
                    start.wait();
                    control.cancel()
                });
                start.wait();
                let publish = control.publish(&temp, &output);
                (cancel.join().unwrap(), publish)
            });
            if cancelled {
                assert_eq!(published.unwrap_err(), EXPORT_CANCELLED);
                assert!(!output.exists());
            } else {
                published.unwrap();
                assert_eq!(fs::read(&output).unwrap(), b"complete");
                assert!(!control.cancel());
            }
        }
    }

    #[test]
    fn real_encoding_can_be_cancelled_and_restarted_without_publishing_a_partial_mp4() {
        if !ffmpeg_tools_available() {
            eprintln!("Skipping export cancellation integration test: FFmpeg/FFprobe unavailable");
            return;
        }
        let dir = TestDir::new();
        let source = dir.0.join("image synthétique.png");
        create_media(
            &source,
            &["-f", "lavfi", "-i", "color=red:s=160x90", "-frames:v", "1"],
        );
        let still = media_reference(&source, "Image", MediaType::Image, None);
        let mut project = ProjectDocument {
            studio_direction: None,
            studio_sources: None,
            id: Uuid::new_v4().to_string(),
            name: "Export annulable".into(),
            resolution: "480p".into(),
            fps: 29.97,
            created_at: 0,
            modified_at: 0,
            schema_version: super::super::SCHEMA_VERSION,
            media: vec![still.clone()],
            timeline: super::super::TimelineData {
                tracks: vec![fixture_track(
                    "V1",
                    MediaType::Video,
                    vec![timeline_clip(&still.id, 0, 0, 5400)],
                )],
            },
        };
        let project_path = dir.0.join("démo export.amvproj");
        fs::write(&project_path, serde_json::to_vec(&project).unwrap()).unwrap();
        let output = dir.0.join("sortie test.mp4");

        for stage in [0.0, 0.15] {
            let control = ExportControl::default();
            let mut seen = false;
            let error = export_controlled(&project, &project_path, &output, &control, |progress| {
                if progress >= stage && progress < 0.98 {
                    seen = true;
                    assert!(control.cancel());
                    assert!(control.cancel());
                }
            })
            .unwrap_err();
            assert_eq!(error, EXPORT_CANCELLED);
            assert!(seen);
            assert!(!output.exists());
            assert!(!fs::read_dir(&dir.0).unwrap().any(|item| {
                item.unwrap()
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".amv-export-")
            }));
        }

        project.timeline.tracks[0].clips[0].duration = project_frame(15);
        let control = ExportControl::default();
        let cancelled = export_controlled(&project, &project_path, &output, &control, |progress| {
            if progress == 0.99 {
                assert!(control.cancel());
            }
        });
        assert_eq!(cancelled.unwrap_err(), EXPORT_CANCELLED);
        assert!(!output.exists());
        assert!(!fs::read_dir(&dir.0).unwrap().any(|item| {
            item.unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".amv-export-")
        }));

        let control = ExportControl::default();
        let conflict = export_controlled(&project, &project_path, &output, &control, |progress| {
            if progress == 0.99 {
                fs::write(&output, b"fichier concurrent").unwrap();
            }
        });
        assert!(conflict.unwrap_err().contains("sans écraser"));
        assert_eq!(fs::read(&output).unwrap(), b"fichier concurrent");

        let retry = dir.0.join("nouvel essai.mp4");
        let control = ExportControl::default();
        export_controlled(&project, &project_path, &retry, &control, |progress| {
            if progress == 1.0 {
                assert!(!control.cancel());
            }
        })
        .unwrap();
        let red = sample_rgb(&retry, 0.1);
        assert!(red[0] > 200 && red[1] < 40);
        let auto_path = dir.0.join("automatique.mp4");
        let auto_result = export_controlled_with_decoder(
            &project,
            &project_path,
            &auto_path,
            &ExportControl::default(),
            |_| {},
            None,
            H264Encoder::Auto,
        )
        .unwrap();
        assert!(auto_path.is_file());
        assert!(!auto_result.encoder_used.is_empty());
        assert!(sample_rgb(&auto_path, 0.1)[0] > 200);
        assert!(
            decoded_audio(&retry)
                .iter()
                .all(|sample| sample.abs() < 0.002)
        );
        assert!(!fs::read_dir(&dir.0).unwrap().any(|item| {
            item.unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".amv-export-")
        }));
    }
}

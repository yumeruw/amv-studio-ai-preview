//! Editable interchange from the current document, independent of the MP4 render settings.
use super::{
    ExportControl, ExportJobs, ExportProgress, ExportReservation, ExportStage, MediaReference,
    MediaType, ProjectDocument, TimelineClip, TimelineTrack, canonical_existing_project_path,
    canonical_local_media_path, effective_clip_audio, first_frame_at, frame_seconds,
    output_dimensions, project_frame_rate, resolve_media_path, validate_document,
};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::Path;
use tauri::{Emitter, Manager};

mod otio;
mod xml;

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Xml,
    Otio,
}

impl Format {
    fn extension(self) -> &'static str {
        match self {
            Self::Xml => "xml",
            Self::Otio => "otio",
        }
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ExchangeResult {
    output_path: String,
    clips: usize,
    sources: usize,
    frames: u64,
    audio_tracks: usize,
    video_tracks: usize,
}

#[derive(Clone, Copy)]
struct Rate(u32, u32);
impl Rate {
    fn fps(self) -> f64 {
        f64::from(self.0) / f64::from(self.1)
    }
    fn sequence_frame(self, seconds: f64) -> u64 {
        first_frame_at(seconds, self.0, self.1)
    }
}

struct Source {
    id: usize,
    name: String,
    url: String,
    kind: MediaType,
    rate: Rate,
    size: (u32, u32),
    duration: f64,
    channels: u32,
    channel_offset: u32,
    total_channels: u32,
    sample_rate: u32,
}

struct Cut<'a> {
    clip: &'a TimelineClip,
    source: &'a Source,
    start: u64,
    end: u64,
    offset: f64,
    audible: bool,
    db: f64,
}

impl Cut<'_> {
    fn enabled(&self, audio: bool) -> bool {
        if audio {
            self.audible
        } else {
            self.clip.transform.is_none_or(|t| t.opacity > 0.0)
        }
    }
}

struct Lane<'a> {
    track: &'a TimelineTrack,
    audio: bool,
    cuts: Vec<Cut<'a>>,
}

struct Sequence<'a> {
    project: &'a ProjectDocument,
    rate: Rate,
    size: (u32, u32),
    frames: u64,
    lanes: Vec<Lane<'a>>,
}

fn file_url(path: &Path) -> Result<String, String> {
    let url = reqwest::Url::from_file_path(path)
        .map_err(|_| "Impossible de convertir le chemin du média en URL locale.")?;
    Ok(url.to_string())
}

fn read_source(
    media: &MediaReference,
    project: &Path,
    id: usize,
    sequence_rate: Rate,
    control: &ExportControl,
) -> Result<Source, String> {
    let resolved = resolve_media_path(&media.path, project);
    let path = canonical_local_media_path(&resolved).map_err(|_| {
        format!(
            "Média introuvable. Reliez « {} » avant l’export.",
            media.name
        )
    })?;
    if !path.is_file() {
        return Err(format!("Média inaccessible. Vérifiez « {} ».", media.name));
    }
    let mut source = Source {
        id,
        name: media.name.clone(),
        url: file_url(&path)?,
        kind: media.media_type.clone(),
        rate: sequence_rate,
        size: (0, 0),
        duration: 0.0,
        channels: 0,
        channel_offset: 0,
        total_channels: 0,
        sample_rate: 48000,
    };
    if source.kind == MediaType::Image {
        if let Some(data) = &media.metadata {
            source.size = (
                data["width"].as_u64().unwrap_or_default() as u32,
                data["height"].as_u64().unwrap_or_default() as u32,
            );
        }
        return Ok(source);
    }
    // Project metadata does not record whether a video contains usable sound.
    // Probe each distinct input once, not once per cut or audio channel.
    let streams = crate::probe_av_streams_controlled(&path, &|| control.check());
    control.check()?;
    let streams = streams?;
    let primary = if source.kind == MediaType::Video {
        let video = streams
            .video_stream()
            .ok_or_else(|| format!("Piste vidéo absente. Vérifiez « {} ».", source.name))?;
        source.size = (
            video.width.unwrap_or_default(),
            video.height.unwrap_or_default(),
        );
        if let Some(rate) = crate::parse_frame_rate(video.avg_frame_rate.as_deref())
            .or_else(|| crate::parse_frame_rate(video.r_frame_rate.as_deref()))
            && let (Ok(n), Ok(d)) = (
                u32::try_from(rate.numerator),
                u32::try_from(rate.denominator),
            )
        {
            source.rate = Rate(n, d);
        }
        video
    } else {
        streams
            .audio_stream()
            .ok_or_else(|| format!("Piste audio absente. Vérifiez « {} ».", source.name))?
    };
    source.duration = streams
        .format
        .as_ref()
        .and_then(|f| crate::parse_nonnegative_seconds(f.duration.as_deref()))
        .or_else(|| crate::parse_nonnegative_seconds(primary.duration.as_deref()))
        .unwrap_or_default();
    if let Some(audio) = streams.audio_stream() {
        // Interchange numbers source channels across streams. Keep the default
        // language even when the file contains another stereo pair before it.
        for stream in streams
            .streams
            .iter()
            .filter(|s| s.codec_type.as_deref() == Some("audio"))
        {
            let count = stream.channels.unwrap_or(2).clamp(1, 64);
            if std::ptr::eq(stream, audio) {
                source.channel_offset = source.total_channels;
                source.channels = count;
            }
            source.total_channels += count;
        }
        source.sample_rate =
            crate::parse_positive_integer(audio.sample_rate.as_deref()).unwrap_or(48000);
    }
    Ok(source)
}

type Sources = HashMap<String, Source>;

fn build_sequence<'a>(
    project: &'a ProjectDocument,
    sources: &'a Sources,
    rate: Rate,
) -> Result<Sequence<'a>, String> {
    let tracks = &project.timeline.tracks;
    let any_solo = tracks
        .iter()
        .any(|t| t.audio.as_ref().is_some_and(|a| a.solo));
    let mut frames = 0;
    let mut lanes = Vec::new();
    // AMV stores the foreground first. Both interchange formats stack video bottom up.
    let visuals = tracks
        .iter()
        .rev()
        .filter(|t| t.kind == MediaType::Video)
        .map(|t| (t, false));
    let audio = tracks
        .iter()
        .filter(|t| t.kind == MediaType::Audio)
        .map(|t| (t, true));
    let embedded = tracks
        .iter()
        .filter(|t| t.kind == MediaType::Video)
        .map(|t| (t, true));
    for (track, sound) in visuals.chain(audio).chain(embedded) {
        let mut cuts = Vec::new();
        for clip in &track.clips {
            let source = sources
                .get(&clip.media_id.to_ascii_lowercase())
                .ok_or("mediaPreviewDenied")?;
            if sound && source.channels == 0 {
                continue;
            }
            let at = frame_seconds(&clip.start, "start")?;
            let start = rate.sequence_frame(at);
            let duration = frame_seconds(&clip.duration, "duration")?;
            let offset = frame_seconds(&clip.source_in, "source_in")?;
            let required = offset + duration * clip.playback_rate.unwrap_or(1.0);
            if source.kind != MediaType::Image
                && source.duration > 0.0
                && required > source.duration + 0.001
            {
                return Err(format!(
                    "Le clip dépasse la durée de « {} » ({:.3} s disponibles, {:.3} s requises). Vérifiez la source.",
                    source.name, source.duration, required
                ));
            }
            let end = rate.sequence_frame(at + duration);
            if start >= end || end > i32::MAX as u64 {
                return Err(format!(
                    "Durée incompatible avec une timeline à l’image près pour « {} ».",
                    source.name
                ));
            }
            frames = frames.max(end);
            let (audible, db) = effective_clip_audio(track, clip, any_solo);
            cuts.push(Cut {
                clip,
                source,
                start,
                end,
                offset,
                audible,
                db,
            });
        }
        if sound && track.kind == MediaType::Video && cuts.is_empty() {
            continue;
        }
        cuts.sort_by_key(|cut| cut.start);
        lanes.push(Lane {
            track,
            audio: sound,
            cuts,
        });
    }
    if frames == 0 {
        return Err("La timeline ne contient aucun clip exportable.".into());
    }
    Ok(Sequence {
        project,
        rate,
        size: output_dimensions(&project.resolution)?,
        frames,
        lanes,
    })
}

fn write_timeline(
    project: &ProjectDocument,
    project_path: &Path,
    output: &Path,
    format: Format,
    control: &ExportControl,
    progress: impl Fn(f64),
    authorize: impl Fn(&str) -> Result<(), String>,
) -> Result<ExchangeResult, String> {
    control.check()?;
    validate_document(project)?;
    canonical_existing_project_path(project_path)?;
    if !output.is_absolute()
        || !output
            .extension()
            .and_then(|s| s.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case(format.extension()))
    {
        return Err(format!(
            "Le fichier de sortie doit utiliser l’extension .{}.",
            format.extension()
        ));
    }
    if output.exists() {
        return Err("Ce fichier existe déjà. Choisissez un autre nom.".into());
    }
    let parent = output
        .parent()
        .ok_or("Le dossier de destination est inaccessible.")?;
    let (n, d) = project_frame_rate(project.fps).ok_or("Cadence incompatible.")?;
    let rate = Rate(n, d);
    let clips: Vec<_> = project
        .timeline
        .tracks
        .iter()
        .flat_map(|t| &t.clips)
        .collect();
    let used: HashSet<_> = clips
        .iter()
        .map(|c| c.media_id.to_ascii_lowercase())
        .collect();
    let media: Vec<_> = project
        .media
        .iter()
        .filter(|m| used.contains(&m.id.to_ascii_lowercase()))
        .collect();
    for item in &media {
        control.check()?;
        authorize(&item.path)?;
    }
    let mut sources = Sources::new();
    // Limit simultaneous decoders and keep file IDs stable regardless of probe order.
    for batch in media.chunks(3) {
        control.check()?;
        let first = sources.len();
        progress(first as f64 / media.len() as f64);
        std::thread::scope(|scope| {
            let jobs: Vec<_> = batch
                .iter()
                .enumerate()
                .map(|(index, item)| {
                    let job = scope.spawn(move || {
                        read_source(item, project_path, first + index + 1, rate, control)
                    });
                    (item, job)
                })
                .collect();
            for (item, job) in jobs {
                let source = job.join().map_err(|_| "Lecture du média interrompue.")??;
                sources.insert(item.id.to_ascii_lowercase(), source);
            }
            Ok::<_, String>(())
        })?;
    }
    let seq = build_sequence(project, &sources, rate)?;
    progress(1.0);
    control.check()?;
    let content = match format {
        Format::Xml => xml::encode(&seq),
        Format::Otio => otio::encode(&seq)?,
    };
    let mut temp = tempfile::NamedTempFile::new_in(parent)
        .map_err(|err| format!("Impossible d’accéder au dossier de destination : {err}"))?;
    temp.write_all(content.as_bytes())
        .and_then(|()| temp.as_file().sync_all())
        .map_err(|e| format!("Impossible d’écrire la timeline : {e}"))?;
    control.begin_publication()?;
    temp.persist_noclobber(output).map_err(|err| {
        if err.error.kind() == std::io::ErrorKind::AlreadyExists {
            "Ce fichier existe déjà. Choisissez un autre nom.".to_string()
        } else {
            format!("Impossible d’enregistrer la timeline : {err}")
        }
    })?;
    let audio_tracks = seq.lanes.iter().filter(|t| t.audio).count();
    Ok(ExchangeResult {
        output_path: output.to_string_lossy().into_owned(),
        clips: clips.len(),
        sources: sources.len(),
        frames: seq.frames,
        video_tracks: seq.lanes.len() - audio_tracks,
        audio_tracks,
    })
}

#[tauri::command]
pub async fn export_editable_timeline(
    window: tauri::WebviewWindow,
    project: ProjectDocument,
    project_path: String,
    session_id: String,
    output_path: String,
    request_id: String,
    format: Format,
) -> Result<ExchangeResult, String> {
    let app = window.app_handle().clone();
    let control = app
        .state::<ExportJobs>()
        .claim(window.label(), &request_id)?;
    let reservation = ExportReservation(app.clone());
    let _work = crate::app_updates::AppUpdates::begin_work(window.app_handle())?;
    if crate::media_project_path(&app, &session_id)?.as_deref() != Some(&project_path) {
        return Err("mediaPreviewDenied".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let _reservation = reservation;
        write_timeline(
            &project,
            Path::new(&project_path),
            Path::new(&output_path),
            format,
            &control,
            |progress| {
                let _ = window.emit(
                    "timeline-export-progress",
                    ExportProgress {
                        request_id: request_id.clone(),
                        stage: ExportStage::CheckingSources,
                        progress,
                    },
                );
            },
            |path| crate::require_media_reference(&app, &session_id, path).map(|_| ()),
        )
    })
    .await
    .map_err(|e| format!("Écriture de la timeline interrompue : {e}"))?
}

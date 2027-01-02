//! A fresh editable copy on each launch. All media comes from the application.
use crate::{
    ClipTransform, CreateRequest, FrameTime, MediaReference, MediaType, ProjectSessionResponse,
    ProjectSessions, TimelineClip, TimelineMarker, TimelineTrack, apply_media_approval,
    canonical_local_media_path, create_project_from_document_file, new_project_document,
    project_media_paths, projects_dir, recent_projects_file, remember_approved_project,
    remember_recent_project,
};
use std::{fs, io::Write, path::Path};
use tauri::Manager;
use uuid::Uuid;

const TITLE: &str = "Ligne de nuit";
const ASSETS: [(&str, &[u8]); 4] = [
    ("skyline.mp4", include_bytes!("../demo/skyline.mp4")),
    ("express.mp4", include_bytes!("../demo/express.mp4")),
    ("eclipse.mp4", include_bytes!("../demo/eclipse.mp4")),
    ("pulse.wav", include_bytes!("../demo/pulse.wav")),
];

fn copy_folder(root: &Path) -> Result<(tempfile::TempDir, String), String> {
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let root = canonical_local_media_path(root).map_err(|e| e.to_string())?;
    let mut copy = 1u64;
    loop {
        let name = if copy == 1 {
            TITLE.to_owned()
        } else {
            format!("{TITLE} ({copy})")
        };
        // Atomic directory creation also protects simultaneous launches. TempDir
        // rolls back an unfinished copy without touching any previous project.
        match tempfile::Builder::new()
            .prefix(&name)
            .rand_bytes(0)
            .tempdir_in(&root)
        {
            Ok(dir) => return Ok((dir, name)),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => copy += 1,
            Err(error) => return Err(error.to_string()),
        }
    }
}

fn clip(media: &MediaReference, start: i64, source_in: i64, length: i64) -> TimelineClip {
    let frame = |value| FrameTime {
        value,
        timebase_num: 1,
        timebase_den: 30,
    };
    TimelineClip {
        id: Uuid::new_v4().to_string(),
        media_id: media.id.clone(),
        start: frame(start),
        source_in: frame(source_in),
        duration: frame(length),
        playback_rate: None,
        transform: None,
        audio: None,
        locked_for_agent: None,
    }
}

pub(super) fn create_copy(
    sessions: &ProjectSessions,
    root: &Path,
    french: bool,
) -> Result<ProjectSessionResponse, String> {
    let (dir, name) = copy_folder(root)?;
    let path = dir.path().join(format!("{name}.amvproj"));
    let mut document = new_project_document(CreateRequest {
        name,
        resolution: "720p".into(),
        fps: 30.0,
    })?;
    for (name, bytes) in ASSETS {
        let target = dir.path().join(name);
        let mut file = fs::File::create_new(&target).map_err(|e| e.to_string())?;
        file.write_all(bytes)
            .and_then(|_| file.sync_all())
            .map_err(|e| e.to_string())?;
        let audio = name.ends_with(".wav");
        let metadata = if audio {
            serde_json::json!({"duration_seconds": 16.0, "codec": "pcm_s16le", "sample_rate_hz": 48000, "channels": 2})
        } else {
            serde_json::json!({"duration_seconds": 6.0, "codec": "h264", "width": 1280, "height": 720,
                "frame_rate": {"numerator": 30, "denominator": 1}})
        };
        document.media.push(MediaReference {
            id: Uuid::new_v4().to_string(),
            path: target.to_str().ok_or("Invalid demo path")?.to_owned(),
            name: name.into(),
            media_type: if audio {
                MediaType::Audio
            } else {
                MediaType::Video
            },
            metadata: Some(metadata),
            missing: false,
        });
    }
    let video = [
        // Source, timeline start, source in, length (all in frames).
        (0, 0, 0, 90),
        (1, 90, 0, 60),
        (2, 150, 0, 30),
        (0, 180, 90, 45),
        (1, 225, 60, 45),
        (2, 270, 75, 60),
        (1, 330, 120, 60),
        (0, 390, 90, 90),
    ]
    .into_iter()
    .map(|(index, start, offset, length)| {
        let mut shot = clip(&document.media[index], start, offset, length);
        if start == 180 {
            shot.transform = Some(ClipTransform {
                x: -9.0,
                y: 3.0,
                zoom: 135.0,
                rotation: 0.0,
                opacity: 100.0,
            });
        }
        shot
    })
    .collect();
    let track = |name: &str, kind, clips| TimelineTrack {
        id: Uuid::new_v4().to_string(),
        name: name.into(),
        kind,
        clips,
        audio: None,
        locked: false,
    };
    document.timeline.tracks = vec![
        track("V1", MediaType::Video, video),
        track(
            "A1",
            MediaType::Audio,
            vec![clip(&document.media[3], 0, 0, 480)],
        ),
    ];
    document.timeline.markers = [
        (90, "Passage du train", "Passing train"),
        (150, "Éclipse", "Eclipse"),
        (180, "Plan recadré", "Reframed shot"),
        (390, "Dernier plan", "Final shot"),
    ]
    .into_iter()
    .map(|(frame, fr, en)| TimelineMarker {
        id: Uuid::new_v4().to_string(),
        frame,
        label: if french { fr } else { en }.into(),
    })
    .collect();
    let mut response = create_project_from_document_file(sessions, &path, document, None)?;
    let paths = project_media_paths(&response.document, &path);
    apply_media_approval(sessions, &mut response, paths)?;
    let _ = dir.keep();
    Ok(response)
}

#[tauri::command]
pub(crate) async fn create_demo_project(
    app: tauri::AppHandle,
    locale: String,
) -> Result<ProjectSessionResponse, String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let sessions = app.state::<ProjectSessions>();
        let response = create_copy(&sessions, &projects_dir(&app)?, locale == "fr")?;
        remember_approved_project(&app, &response)?;
        if let Err(e) = recent_projects_file(&app)
            .and_then(|index| remember_recent_project(&sessions, &index, Path::new(&response.path)))
        {
            eprintln!("Could not add demo to recent projects: {e}");
        }
        Ok(response)
    })
    .await
    .map_err(|e| e.to_string())?
}

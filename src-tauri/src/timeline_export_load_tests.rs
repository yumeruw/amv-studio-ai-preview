#[test]
#[ignore = "real FFmpeg load and profiling suite"]
fn exports_large_timelines_with_long_original_paths() {
    use crate::{ProjectWriteMode, load_project_from_path, save_project_to_path};
    use std::time::Instant;

    assert!(ffmpeg_tools_available());
    let dir = TestDir::new();
    let source_folder = dir
        .0
        .join(format!("Sources étalonnées {}", "d".repeat(110)));
    fs::create_dir(&source_folder).unwrap();
    let source = source_folder.join("séquence couleur originale.mp4");
    eprintln!(
        "Original path: {} UTF-16 code units",
        source.to_string_lossy().encode_utf16().count()
    );
    create_media(
        &source,
        &[
            "-f",
            "lavfi",
            "-i",
            "color=red:s=320x180:r=30:d=1",
            "-f",
            "lavfi",
            "-i",
            "color=blue:s=320x180:r=30:d=1",
            "-filter_complex",
            "[0:v][1:v]concat=n=2:v=1:a=0[v]",
            "-map",
            "[v]",
            "-c:v",
            "libx264",
        ],
    );
    let source_bytes = fs::read(&source).unwrap();
    let mut sources = vec![media_reference(
        &source,
        "Séquence 0",
        MediaType::Video,
        Some(2.0),
    )];
    for i in 1..40 {
        let path = source_folder.join(format!("séquence numéro {i:02} originale.mp4"));
        fs::copy(&source, &path).unwrap();
        sources.push(media_reference(
            &path,
            &format!("Séquence {i}"),
            MediaType::Video,
            Some(2.0),
        ));
    }
    let music = dir.0.join("musique témoin.wav");
    create_media(
        &music,
        &[
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=1000:sample_rate=48000:duration=70",
        ],
    );
    let music = media_reference(&music, "Musique", MediaType::Audio, Some(70.0));
    let nvenc = std::env::var_os("AMV_EXPORT_LOAD_NVENC").is_some();
    let encoder = if nvenc {
        H264Encoder::Nvenc
    } else {
        H264Encoder::Libx264
    };
    let full_hd = std::env::var_os("AMV_EXPORT_LOAD_1080P").is_some();
    let counts = std::env::var("AMV_EXPORT_LOAD_COUNTS").unwrap_or("10,100,250,500,1000".into());
    for count in counts.split(',').map(|value| value.parse::<i64>().unwrap()) {
        let cuts = (0..count)
            .map(|i| {
                let source = if i % 2 == 0 {
                    &sources[0]
                } else {
                    &sources[i as usize % sources.len()]
                };
                let mut clip = timeline_clip(&source.id, i * 2, if i % 2 == 0 { 3 } else { 35 }, 2);
                for time in [&mut clip.start, &mut clip.source_in, &mut clip.duration] {
                    time.timebase_den = 30;
                    time.timebase_num = 1;
                }
                clip.playback_rate = Some(if i % 2 == 0 { 0.9 } else { 1.1 });
                clip.audio = Some(crate::ClipAudioSettings {
                    muted: true,
                    volume_db: 0.0,
                });
                clip
            })
            .collect();
        let mut soundtrack = timeline_clip(&music.id, 0, 0, count * 2);
        soundtrack.duration.timebase_num = 1;
        soundtrack.duration.timebase_den = 30;
        let document = ProjectDocument {
            studio_direction: None,
            studio_sources: None,
            id: Uuid::new_v4().to_string(),
            name: "Essai de charge Studio".into(),
            resolution: "1080p".into(),
            fps: 30.0,
            created_at: 0,
            modified_at: 0,
            schema_version: crate::SCHEMA_VERSION,
            timeline: crate::TimelineData {
                tracks: vec![
                    fixture_track("V1", MediaType::Video, cuts),
                    fixture_track("A1", MediaType::Audio, vec![soundtrack]),
                ],
            },
            media: sources.iter().cloned().chain([music.clone()]).collect(),
        };
        let project_path = dir.0.join(format!("{count} plans.amvproj"));
        save_project_to_path(&document, &project_path, ProjectWriteMode::CreateNew).unwrap();
        let project = load_project_from_path(&project_path).unwrap();
        let export = dir.0.join(format!("{count} plans.mp4"));
        let started = Instant::now();
        let result = export_controlled_with_settings(
            &project,
            &project_path,
            &export,
            &ExportControl::default(),
            |_, _| {},
            None,
            encoder,
            Some(if full_hd { (1920, 1080) } else { (320, 180) }),
            Some((VideoQuality::Standard, None)),
            &ExportOutputOptions::default(),
        );
        eprintln!(
            "{count} clips: {:.3}s {:?}",
            started.elapsed().as_secs_f64(),
            result.as_ref().map(|r| &r.encoder_used)
        );
        let result = result.unwrap();
        assert_eq!(
            result.encoder_used,
            if nvenc { "h264_nvenc" } else { "libx264" }
        );
        let probe = run_ffprobe(&export).unwrap();
        let video = &probe["streams"][0];
        assert!(
            (video["duration"].as_str().unwrap().parse::<f64>().unwrap() - count as f64 / 15.0)
                .abs()
                < 0.00001
        );
        let pixels = media_command("ffmpeg")
            .unwrap()
            .args(["-v", "error", "-xerror", "-i"])
            .arg(&export)
            .args([
                "-map",
                "0:v",
                "-vf",
                "scale=1:1,format=rgb24",
                "-threads",
                "1",
                "-f",
                "rawvideo",
                "pipe:1",
            ])
            .output()
            .unwrap();
        assert!(
            pixels.status.success(),
            "{}",
            String::from_utf8_lossy(&pixels.stderr)
        );
        assert_eq!(pixels.stdout.len(), count as usize * 6);
        for (frame, pixel) in pixels.stdout.chunks_exact(3).enumerate() {
            let dominant = if frame / 2 % 2 == 0 { 0 } else { 2 };
            assert!(pixel[dominant] > 170, "frame {frame}: {pixel:?}");
        }
        let audio = decoded_audio(&export);
        for time in [0.1, count as f64 / 30.0, count as f64 / 15.0 - 0.1] {
            assert!(
                tone_amplitude_at(&audio, time, 1000.0) > 0.03,
                "audio at {time}"
            );
        }
        eprintln!("Output: {} bytes", fs::metadata(export).unwrap().len());
    }
    assert_eq!(fs::read(&source).unwrap(), source_bytes);
    assert!(fs::read_dir(&dir.0).unwrap().all(|entry| {
        !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".amv-export-")
    }));
}

#[test]
fn batched_export_preserves_layers_gaps_and_audio_across_group_boundaries() {
    let dir = TestDir::new();
    let red_path = dir.0.join("red.png");
    let blue_path = dir.0.join("blue.png");
    let low_path = dir.0.join("1000.wav");
    let high_path = dir.0.join("1700.wav");
    for (path, color) in [(&red_path, "red"), (&blue_path, "blue")] {
        create_media(
            path,
            &[
                "-f",
                "lavfi",
                "-i",
                &format!("color={color}:s=160x90"),
                "-frames:v",
                "1",
            ],
        );
    }
    for (path, hz) in [(&low_path, 1000), (&high_path, 1700)] {
        create_media(
            path,
            &[
                "-f",
                "lavfi",
                "-i",
                &format!("sine=frequency={hz}:sample_rate=48000:duration=2"),
            ],
        );
    }
    let red = media_reference(&red_path, "red", MediaType::Image, None);
    let blue = media_reference(&blue_path, "blue", MediaType::Image, None);
    let low = media_reference(&low_path, "1000 Hz", MediaType::Audio, Some(2.0));
    let high = media_reference(&high_path, "1700 Hz", MediaType::Audio, Some(2.0));
    let layers = vec![
        fixture_track(
            "V1",
            MediaType::Video,
            vec![timeline_clip(&red.id, 4, 0, 1)],
        ),
        fixture_track(
            "V2",
            MediaType::Video,
            (0..20)
                .filter(|index| *index != 6)
                .map(|index| timeline_clip(&blue.id, index * 3, 0, 3))
                .collect(),
        ),
    ];
    let audio_tracks = (0..18).map(|index| {
        let (source, start, gain) = match index {
            0 => (&low, 0, 0.0),
            17 => (&high, 6, -6.0),
            _ => (&low, 0, -60.0),
        };
        let mut clip = timeline_clip(&source.id, start, 3, 30);
        clip.audio = Some(crate::ClipAudioSettings {
            muted: false,
            volume_db: gain,
        });
        fixture_track(&format!("A{index}"), MediaType::Audio, vec![clip])
    });
    let project = ProjectDocument {
        studio_direction: None,
        studio_sources: None,
        id: Uuid::new_v4().to_string(),
        name: "Groupes audio et vidéo".into(),
        resolution: "480p".into(),
        fps: 29.97,
        created_at: 0,
        modified_at: 0,
        schema_version: crate::SCHEMA_VERSION,
        timeline: crate::TimelineData {
            tracks: layers.into_iter().chain(audio_tracks).collect(),
        },
        media: vec![red, blue, low, high],
    };
    let project_path = dir.0.join("groupes.amvproj");
    fs::write(&project_path, serde_json::to_vec(&project).unwrap()).unwrap();
    let output = dir.0.join("groupes.mp4");
    let run =
        |control: &ExportControl, audio_enabled, callback: &mut dyn FnMut(ExportStage, f64)| {
            export_controlled_with_settings(
                &project,
                &project_path,
                &output,
                control,
                callback,
                None,
                H264Encoder::Libx264,
                Some((320, 180)),
                None,
                &ExportOutputOptions {
                    audio_enabled: Some(audio_enabled),
                    ..Default::default()
                },
            )
        };
    let control = ExportControl::default();
    let cancelled = run(&control, true, &mut |stage, ratio| {
        if stage == ExportStage::Encoding && ratio > 0.0 {
            assert!(control.cancel());
        }
    });
    assert_eq!(cancelled.unwrap_err(), EXPORT_CANCELLED);
    assert!(!output.exists());
    assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 5);

    let mut did_mix = false;
    run(&ExportControl::default(), true, &mut |stage, _| {
        did_mix |= stage == ExportStage::MixingAudio;
    })
    .unwrap();
    assert!(did_mix);
    let at_frame = |frame: f64| sample_rgb(&output, (frame - 0.25).max(0.0) * 1_001.0 / 30_000.0);
    assert!(at_frame(4.0)[0] > 200 && at_frame(5.0)[2] > 200);
    assert!(at_frame(18.0).iter().all(|value| *value < 30) && at_frame(21.0)[2] > 200);
    assert!(at_frame(48.0)[2] > 200);
    let audio = decoded_audio(&output);
    assert!(tone_amplitude_at(&audio, 0.1, 1000.0) > 0.02);
    assert!(tone_amplitude_at(&audio, 0.1, 1700.0) < 0.005);
    let ratio = tone_amplitude_at(&audio, 0.7, 1700.0) / tone_amplitude_at(&audio, 0.7, 1000.0);
    assert!((0.42..0.58).contains(&ratio), "{ratio}");
    assert!(tone_amplitude_at(&audio, 1.4, 1700.0) < 0.005);

    fs::remove_file(&output).unwrap();
    run(&ExportControl::default(), false, &mut |stage, _| {
        assert_ne!(stage, ExportStage::MixingAudio);
    })
    .unwrap();
    assert_eq!(
        run_ffprobe(&output).unwrap()["streams"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 6);
}

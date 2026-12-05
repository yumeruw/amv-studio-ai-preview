use crate::external_process::media_command;
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};

use serde::Serialize;
use sha2::{Digest, Sha256};

const UNSUPPORTED: &str = "Ce WAV ne présente pas une courte troncature PCM en fin de fichier. Une copie complète est nécessaire.";

#[derive(Debug, Serialize)]
pub(crate) struct RecoveredWave {
    path: String,
    missing_seconds: f64,
}

struct Tail {
    data_offset: u64,
    available: u32,
    missing_seconds: f64,
}

fn pcm_tail(file: &mut File, size: u64) -> Result<Tail, String> {
    let mut header = [0; 12];
    file.read_exact(&mut header).map_err(|_| UNSUPPORTED)?;
    let number = |bytes: &[u8]| u32::from_le_bytes(bytes.try_into().unwrap());
    let declared_end = u64::from(number(&header[4..8])) + 8;
    if &header[..4] != b"RIFF"
        || &header[8..] != b"WAVE"
        || declared_end <= size
        || declared_end > u64::from(u32::MAX)
    {
        return Err(UNSUPPORTED.into());
    }
    let mut format = None;
    // Bound work even on files with very large metadata or many tiny chunks.
    for _ in 0..256 {
        let mut chunk = [0; 8];
        file.read_exact(&mut chunk).map_err(|_| UNSUPPORTED)?;
        let len = u64::from(number(&chunk[4..]));
        let offset = file.stream_position().map_err(|e| e.to_string())?;
        let end = offset + len + len % 2;
        if &chunk[..4] == b"data" {
            let (block, bytes_per_second) = format.ok_or(UNSUPPORTED)?;
            if end != declared_end || offset >= size || end <= size || len % block != 0 {
                return Err(UNSUPPORTED.into());
            }
            let available = (size - offset) / block * block;
            let missing = len - available;
            if available == 0 || missing == 0 || missing > bytes_per_second || missing * 100 > len {
                return Err(UNSUPPORTED.into());
            }
            return Ok(Tail {
                data_offset: offset,
                available: available as u32,
                missing_seconds: missing as f64 / bytes_per_second as f64,
            });
        }
        if end > size {
            return Err(UNSUPPORTED.into());
        }
        if &chunk[..4] == b"fmt " {
            if len != 16 || format.is_some() {
                return Err(UNSUPPORTED.into());
            }
            let mut fmt = [0; 16];
            file.read_exact(&mut fmt).map_err(|_| UNSUPPORTED)?;
            let word = |start| u64::from(u16::from_le_bytes([fmt[start], fmt[start + 1]]));
            let channels = word(2);
            let rate = u64::from(number(&fmt[4..8]));
            let average = u64::from(number(&fmt[8..12]));
            let block = word(12);
            let bits = word(14);
            if word(0) != 1
                || !(1..=32).contains(&channels)
                || !(1..=384_000).contains(&rate)
                || ![8, 16, 24, 32].contains(&bits)
                || block != channels * bits / 8
                || average != rate * block
            {
                return Err(UNSUPPORTED.into());
            }
            format = Some((block, average));
        }
        file.seek(SeekFrom::Start(end)).map_err(|e| e.to_string())?;
    }
    Err(UNSUPPORTED.into())
}

fn recover(source: &Path, output: &Path) -> Result<RecoveredWave, String> {
    use crate::export_process::{drain_bounded, run};
    let mut input = File::open(source).map_err(|e| e.to_string())?;
    let original = input.metadata().map_err(|e| e.to_string())?;
    let tail = pcm_tail(&mut input, original.len())?;
    let temp = output.with_file_name(format!(".amv-wave-{}.wav", uuid::Uuid::new_v4()));
    let mut copy = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temp)
        .map_err(|e| e.to_string())?;
    let result = (|| {
        input.rewind().map_err(|e| e.to_string())?;
        let bytes = tail.data_offset + u64::from(tail.available);
        if io::copy(&mut (&mut input).take(bytes), &mut copy).map_err(|e| e.to_string())? != bytes {
            return Err("Le fichier source a changé pendant la récupération.".into());
        }
        let current = input.metadata().map_err(|e| e.to_string())?;
        if current.len() != original.len() || current.modified().ok() != original.modified().ok() {
            return Err("Le fichier source a changé pendant la récupération.".into());
        }
        if tail.available % 2 != 0 {
            copy.write_all(&[0]).map_err(|e| e.to_string())?;
        }
        let riff_size = (bytes + u64::from(tail.available % 2) - 8) as u32;
        copy.seek(SeekFrom::Start(4))
            .and_then(|_| copy.write_all(&riff_size.to_le_bytes()))
            .and_then(|_| copy.seek(SeekFrom::Start(tail.data_offset - 4)))
            .and_then(|_| copy.write_all(&tail.available.to_le_bytes()))
            .and_then(|_| copy.sync_all())
            .map_err(|e| e.to_string())?;
        drop(copy);
        let mut ffmpeg = media_command("ffmpeg")?;
        ffmpeg
            .args([
                "-nostdin",
                "-v",
                "error",
                "-xerror",
                "-protocol_whitelist",
                "file",
                "-f",
                "wav",
                "-i",
            ])
            .arg(&temp)
            .args(["-map", "0:a:0", "-f", "null", "-"]);
        run(
            &mut ffmpeg,
            "Validation de la copie WAV",
            Some(std::time::Duration::from_secs(120)),
            || Ok(()),
            |stdout| drain_bounded(stdout, 0).map(|_| ()),
        )?;
        crate::publish_new_temp_file(&temp, output).map_err(|e| {
            format!("Impossible d’enregistrer la copie sans écraser un fichier existant : {e}")
        })?;
        Ok(RecoveredWave {
            path: output.to_string_lossy().into_owned(),
            missing_seconds: tail.missing_seconds,
        })
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

fn recovered_target(source: &Path, root: &Path) -> Result<(PathBuf, Tail), String> {
    let mut file = File::open(source).map_err(|e| e.to_string())?;
    let metadata = file.metadata().map_err(|e| e.to_string())?;
    let tail = pcm_tail(&mut file, metadata.len())?;
    let current = file.metadata().map_err(|e| e.to_string())?;
    if current.len() != metadata.len() || current.modified().ok() != metadata.modified().ok() {
        return Err("Le fichier source a changé pendant la vérification de sa copie.".into());
    }
    let mut key = Sha256::new();
    key.update(b"recovered-wave-v1");
    key.update(source.as_os_str().as_encoded_bytes());
    key.update(metadata.len().to_le_bytes());
    key.update(format!("{:?}", metadata.modified().map_err(|e| e.to_string())?).as_bytes());
    Ok((root.join(format!("{:x}.wav", key.finalize())), tail))
}

fn existing_recovered_copy(source: &Path, root: &Path) -> Result<Option<RecoveredWave>, String> {
    let (output, tail) = recovered_target(source, root)?;
    let expected_size =
        tail.data_offset + u64::from(tail.available) + u64::from(tail.available % 2);
    if !output
        .metadata()
        .is_ok_and(|metadata| metadata.is_file() && metadata.len() == expected_size)
    {
        return Ok(None);
    }
    crate::validate_wave_length(&canonical_recovered_copy(&output, root)?)?;
    Ok(Some(RecoveredWave {
        path: output.to_string_lossy().into_owned(),
        missing_seconds: tail.missing_seconds,
    }))
}

const INVALID_RECOVERY_PATH: &str = "L’emplacement de la copie WAV récupérée est invalide.";

fn canonical_recovery_root(root: &Path) -> Result<PathBuf, String> {
    let parent = root.parent().ok_or(INVALID_RECOVERY_PATH)?;
    let name = root.file_name().ok_or(INVALID_RECOVERY_PATH)?;
    let direct = parent
        .canonicalize()
        .map_err(|error| error.to_string())?
        .join(name);
    if root.canonicalize().ok().as_ref() != Some(&direct) {
        return Err(INVALID_RECOVERY_PATH.into());
    }
    Ok(direct)
}

fn canonical_recovered_copy(path: &Path, root: &Path) -> Result<PathBuf, String> {
    let canonical_root = canonical_recovery_root(root)?;
    let canonical = crate::canonical_audio_preview_path(path, None)?;
    // The generation and lookup code select one file. Reject redirects even
    // within the recovery directory, where other projects may have copies.
    let name = path.file_name().ok_or(INVALID_RECOVERY_PATH)?;
    if path.parent() != Some(root) || canonical != canonical_root.join(name) {
        return Err(INVALID_RECOVERY_PATH.into());
    }
    Ok(canonical)
}

#[tauri::command]
pub(crate) async fn find_recovered_wave_copy(
    app: tauri::AppHandle,
    source: String,
    session_id: String,
) -> Result<Option<RecoveredWave>, String> {
    recovered_wave_for_preview(&app, source, session_id, false).await
}

#[tauri::command]
pub(crate) async fn recover_wave_copy(
    app: tauri::AppHandle,
    source: String,
    session_id: String,
) -> Result<Option<RecoveredWave>, String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    recovered_wave_for_preview(&app, source, session_id, true).await
}

async fn recovered_wave_for_preview(
    app: &tauri::AppHandle,
    source: String,
    session_id: String,
    create: bool,
) -> Result<Option<RecoveredWave>, String> {
    // Projects reference this copy directly. Store it outside evictable caches.
    let root = crate::test_paths::dir(app, "local-data")?.join("recovered-audio");
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::require_media_reference(&app, &session_id, &source)?;
        resolve_recovered_wave_for_preview(
            Path::new(&source),
            &root,
            create,
            |path| crate::media_is_authorized(&app, path, &session_id),
            |path| {
                crate::add_approved_media_path(&app, &session_id, path)?;
                crate::grant_media(&app, path, &session_id).map(|_| ())
            },
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

fn resolve_recovered_wave_for_preview(
    source: &Path,
    root: &Path,
    create: bool,
    is_allowed: impl FnOnce(&Path) -> bool,
    allow: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<Option<RecoveredWave>, String> {
    let source = crate::canonical_audio_preview_path(source, None)?;
    if !source
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("wav"))
        || !is_allowed(&source)
    {
        return Err("Le WAV source n’est pas autorisé.".into());
    }
    let mut copy = match existing_recovered_copy(&source, root) {
        Ok(Some(copy)) => copy,
        Ok(None) if create => {
            fs::create_dir_all(root).map_err(|e| e.to_string())?;
            canonical_recovery_root(root)?;
            let (output, _) = recovered_target(&source, root)?;
            recover(&source, &output)?
        }
        Ok(None) => return Ok(None),
        Err(error) if !create && error == UNSUPPORTED => return Ok(None),
        Err(error) => return Err(error),
    };
    let canonical = canonical_recovered_copy(Path::new(&copy.path), root)?;
    allow(&canonical)?;
    copy.path = canonical.to_string_lossy().into_owned();
    Ok(Some(copy))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovered_copy_lookup_reuses_only_the_current_source_version() {
        let root = std::env::temp_dir().join(format!(
            "amvw-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..8]
        ));
        let library = root.join("recovered-audio");
        fs::create_dir_all(&library).unwrap();
        let source = root.join("input.wav");
        let body = 96_000_u32;
        let mut wav = b"RIFF".to_vec();
        wav.extend((36 + body).to_le_bytes());
        wav.extend(b"WAVEfmt ");
        wav.extend(16_u32.to_le_bytes());
        for value in [1_u16, 1] {
            wav.extend(value.to_le_bytes());
        }
        for value in [48_000_u32, 96_000] {
            wav.extend(value.to_le_bytes());
        }
        for value in [2_u16, 16] {
            wav.extend(value.to_le_bytes());
        }
        wav.extend(b"data");
        wav.extend(body.to_le_bytes());
        wav.resize(44 + body as usize - 96, 0);
        fs::write(&source, &wav).unwrap();
        let source = source.canonicalize().unwrap();
        assert!(
            existing_recovered_copy(&source, &library)
                .unwrap()
                .is_none()
        );

        let (target, tail) = recovered_target(&source, &library).unwrap();
        let length = tail.data_offset + u64::from(tail.available) + u64::from(tail.available % 2);
        let mut recovered = wav[..length as usize].to_vec();
        let riff_size = (recovered.len() - 8) as u32;
        recovered[4..8].copy_from_slice(&riff_size.to_le_bytes());
        recovered[tail.data_offset as usize - 4..tail.data_offset as usize]
            .copy_from_slice(&tail.available.to_le_bytes());
        if tail.available % 2 != 0 {
            recovered.push(0);
        }
        fs::write(&target, recovered).unwrap();

        // A new app starts with an empty asset scope. Only authorizing the
        // original used to leave the cached copy inaccessible to music analysis.
        let sibling = library.join("other.wav");
        fs::copy(&target, &sibling).unwrap();
        let canonical_target = target.canonicalize().unwrap();
        let canonical_sibling = sibling.canonicalize().unwrap();
        for create in [false, true] {
            assert!(
                resolve_recovered_wave_for_preview(
                    &source,
                    &library,
                    create,
                    |_| false,
                    |_| panic!("a denied source must not grant access to its copy")
                )
                .is_err()
            );
            let mut allowed = std::collections::HashSet::from([source.clone()]);
            let cached = resolve_recovered_wave_for_preview(
                &source,
                &library,
                create,
                |path| path == source,
                |path| {
                    allowed.insert(path.to_path_buf());
                    Ok(())
                },
            )
            .unwrap()
            .unwrap();
            assert_eq!(Path::new(&cached.path), canonical_target);
            assert!(allowed.contains(&canonical_target));
            assert!(!allowed.contains(&canonical_sibling));
            assert!(
                resolve_recovered_wave_for_preview(
                    &source,
                    &library,
                    create,
                    |_| true,
                    |_| Err("denied".into())
                )
                .is_err()
            );
        }

        wav.push(0);
        fs::write(&source, wav).unwrap();
        assert!(
            existing_recovered_copy(&source, &library)
                .unwrap()
                .is_none()
        );
        let _ = fs::remove_dir_all(root);
    }

    fn check_copy(source: &Path) {
        let root = std::env::temp_dir().join(format!("amv-recovered-{}", uuid::Uuid::new_v4()));
        let source = source.canonicalize().unwrap();
        let mut original = File::open(&source).unwrap();
        let (output, tail) = recovered_target(&source, &root).unwrap();
        let mut granted = None;
        let recovered = resolve_recovered_wave_for_preview(
            &source,
            &root,
            true,
            |path| path == source,
            |path| {
                granted = Some(path.to_path_buf());
                Ok(())
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(Path::new(&recovered.path), output.canonicalize().unwrap());
        assert_eq!(granted.as_deref(), Some(Path::new(&recovered.path)));
        let compared = (|| {
            crate::validate_wave_length(&output)?;
            assert_eq!(recovered.missing_seconds, tail.missing_seconds);
            let mut copy = File::open(&output).unwrap();
            for reader in [&mut original, &mut copy] {
                reader.seek(SeekFrom::Start(tail.data_offset)).unwrap();
            }
            let mut remaining = tail.available as usize;
            let mut a = [0; 64 * 1024];
            let mut b = [0; 64 * 1024];
            while remaining > 0 {
                let len = remaining.min(a.len());
                original.read_exact(&mut a[..len]).unwrap();
                copy.read_exact(&mut b[..len]).unwrap();
                assert_eq!(a[..len], b[..len]);
                remaining -= len;
            }
            assert!(recover(&source, &output).is_err());
            Ok::<_, String>(())
        })();
        fs::remove_file(&output).unwrap();
        fs::remove_dir(&root).unwrap();
        compared.unwrap();
        eprintln!(
            "Copie vérifiée avec FFmpeg strict et PCM identique, fin manquante : {:.6} s",
            recovered.missing_seconds
        );
    }

    #[test]
    fn recovers_only_complete_pcm_samples_and_refuses_overwrite() {
        if !crate::external_process::media_tool_available("ffmpeg") {
            return;
        }
        let body = 96_000_u32;
        let mut wav = b"RIFF".to_vec();
        wav.extend((36 + body).to_le_bytes());
        wav.extend(b"WAVEfmt ");
        wav.extend(16_u32.to_le_bytes());
        for value in [1_u16, 1] {
            wav.extend(value.to_le_bytes());
        }
        for value in [48_000_u32, 96_000] {
            wav.extend(value.to_le_bytes());
        }
        for value in [2_u16, 16] {
            wav.extend(value.to_le_bytes());
        }
        wav.extend(b"data");
        wav.extend(body.to_le_bytes());
        wav.resize(44 + body as usize - 301, 0);
        let source =
            std::env::temp_dir().join(format!("amv-truncated-{}.wav", uuid::Uuid::new_v4()));
        fs::write(&source, &wav).unwrap();
        check_copy(&source);
        assert_eq!(fs::read(&source).unwrap(), wav);
        wav.truncate(45);
        fs::write(&source, &wav).unwrap();
        let mut input = File::open(&source).unwrap();
        assert!(pcm_tail(&mut input, wav.len() as u64).is_err());
        drop(input);
        fs::remove_file(source).unwrap();
    }

    #[test]
    #[ignore = "essai explicite sur un WAV tronqué autorisé via AMV_WAVE_RECOVERY_TEST_FILE"]
    fn recovers_real_recording() {
        let path =
            std::path::PathBuf::from(std::env::var_os("AMV_WAVE_RECOVERY_TEST_FILE").unwrap());
        check_copy(&path);
    }
}

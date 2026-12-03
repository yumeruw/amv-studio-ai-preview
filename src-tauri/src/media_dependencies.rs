use crate::{
    export_process::{drain_bounded, run},
    external_process::{background_command, media_candidates, select_media_pair},
    semantic_model::Progress,
};
use serde::Serialize;
use std::{path::Path, time::Duration};
use tauri::ipc::Channel;

#[derive(Serialize)]
pub(crate) struct Status {
    platform: &'static str,
    arch: &'static str,
    version: Option<String>,
    can_install: bool,
    details: Option<String>,
}

fn version(text: &str, program: &str) -> Option<String> {
    let mut fields = text.split_whitespace();
    if fields.next()? != program || fields.next()? != "version" {
        return None;
    }
    let build = fields.next()?;
    let major = build
        .trim_start_matches('n')
        .split('.')
        .next()?
        .parse::<u32>()
        .ok()?;
    (major >= 6).then(|| build.into())
}

fn verify(dir: &Path, check: &impl Fn() -> Result<(), String>) -> Result<String, String> {
    let output = |program, args: &[&str]| {
        let mut command =
            background_command(dir.join(format!("{program}{}", std::env::consts::EXE_SUFFIX)));
        command.args(args);
        run(
            &mut command,
            program,
            Some(Duration::from_secs(8)),
            check,
            |stdout| {
                drain_bounded(stdout, 256 * 1024)
                    .map(|(bytes, _)| String::from_utf8_lossy(&bytes).into_owned())
            },
        )
    };
    let ffmpeg = version(&output("ffmpeg", &["-version"])?, "ffmpeg");
    let ffprobe = version(&output("ffprobe", &["-version"])?, "ffprobe");
    let build = ffmpeg
        .filter(|build| Some(build) == ffprobe.as_ref())
        .ok_or("FFmpeg and FFprobe must come from the same build (6.0 or later).")?;
    if !output("ffmpeg", &["-hide_banner", "-encoders"])?
        .lines()
        .any(|line| line.split_whitespace().nth(1) == Some("libx264"))
        || !output("ffmpeg", &["-hide_banner", "-filters"])?
            .lines()
            .any(|line| line.split_whitespace().nth(1) == Some("scdet"))
    {
        return Err("The FFmpeg build must provide libx264 and scdet.".into());
    }
    Ok(build)
}

fn can_install() -> bool {
    if cfg!(windows) {
        return cfg!(target_arch = "x86_64")
            && system_tool("curl.exe").is_file()
            && system_tool("tar.exe").is_file();
    }
    cfg!(target_os = "linux") && Path::new("/usr/bin/pkcon").is_file()
}

fn inspect(check: &impl Fn() -> Result<(), String>) -> Result<Status, String> {
    let mut status = Status {
        platform: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        version: None,
        can_install: can_install(),
        details: None,
    };
    for candidate in media_candidates() {
        check()?;
        match verify(&candidate, check) {
            Ok(version) => {
                select_media_pair(Some(candidate));
                status.version = Some(version);
                status.details = None;
                return Ok(status);
            }
            Err(error) => status.details = Some(error),
        }
    }
    select_media_pair(None);
    check()?;
    Ok(status)
}

#[tauri::command]
pub(crate) async fn media_dependencies_status() -> Result<Status, String> {
    tauri::async_runtime::spawn_blocking(|| inspect(&|| Ok(())))
        .await
        .map_err(|error| error.to_string())?
}

pub(crate) fn install(
    root: &Path,
    check: &impl Fn() -> Result<(), String>,
    progress: &Channel<Progress>,
) -> Result<(), String> {
    let status = inspect(check)?;
    if status.version.is_some() {
        return Ok(());
    }
    if !status.can_install {
        return Err("mediaInstallUnavailable".into());
    }
    let report = |stage, completed, total| {
        let _ = progress.send(Progress {
            stage,
            completed,
            total,
            device: None,
        });
    };
    #[cfg(windows)]
    install_windows(root, check, report)?;
    #[cfg(not(windows))]
    {
        let _ = root;
        report("runtime", 0, None);
        let mut command = background_command("/usr/bin/pkcon");
        command.args(["--plain", "--noninteractive", "install", "ffmpeg"]);
        let (output, _) = run(
            &mut command,
            "PackageKit",
            Some(Duration::from_secs(900)),
            check,
            |stdout| drain_bounded(stdout, 16 * 1024),
        )?;
        let status = inspect(check)?;
        return if status.version.is_some() {
            Ok(())
        } else {
            Err(status
                .details
                .unwrap_or_else(|| String::from_utf8_lossy(&output).into_owned()))
        };
    }
    #[cfg(windows)]
    {
        let status = inspect(check)?;
        if status.version.is_none() {
            return Err(status
                .details
                .unwrap_or_else(|| "mediaToolsUnavailable".into()));
        }
        Ok(())
    }
}

fn system_tool(name: &str) -> std::path::PathBuf {
    std::env::var_os("SystemRoot")
        .map(std::path::PathBuf::from)
        .filter(|root| root.is_absolute())
        .unwrap_or_default()
        .join("System32")
        .join(name)
}

#[cfg(windows)]
fn install_windows(
    root: &Path,
    check: &impl Fn() -> Result<(), String>,
    report: impl Fn(&'static str, u64, Option<u64>),
) -> Result<(), String> {
    use crate::{ai_torch_runtime, semantic_model::Scratch};
    use sha2::{Digest, Sha256};
    use std::{fs, io::Read};

    const ARCHIVE: &str = "ffmpeg-9.1-essentials_build.zip";
    const BYTES: u64 = 119_467_219;
    const SHA256: &str = "b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd";
    let download = Scratch::new(root)?;
    let staged = Scratch::new(root)?;
    let archive = download.0.join(ARCHIVE);
    let mut curl = background_command(system_tool("curl.exe"));
    curl.args([
        "-q",
        "--fail",
        "--silent",
        "--show-error",
        "--location",
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
        "--max-filesize",
    ])
    .arg(BYTES.to_string())
    .arg("--output")
    .arg(&archive)
    .arg(format!(
        "https://github.com/GyanD/codexffmpeg/releases/download/9.1/{ARCHIVE}"
    ));
    let mut reported = None;
    run(
        &mut curl,
        "FFmpeg",
        Some(Duration::from_secs(900)),
        || {
            check()?;
            let size = fs::metadata(&archive).map_or(0, |metadata| metadata.len());
            if reported != Some(size) {
                report("download", size, Some(BYTES));
                reported = Some(size);
            }
            Ok(())
        },
        ai_torch_runtime::discard_stdout,
    )?;
    report("verify", 0, None);
    let mut input = fs::File::open(&archive)
        .map_err(|e| e.to_string())?
        .take(BYTES + 1);
    let mut hash = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        check()?;
        let bytes = input.read(&mut buffer).map_err(|e| e.to_string())?;
        if bytes == 0 {
            break;
        }
        hash.update(&buffer[..bytes]);
    }
    if input.limit() != 1 || format!("{:x}", hash.finalize()) != SHA256 {
        return Err("FFmpeg archive SHA-256 mismatch.".into());
    }
    report("runtime", 0, None);
    let mut tar = background_command(system_tool("tar.exe"));
    tar.env_remove("TAR_OPTIONS")
        .current_dir(&staged.0)
        .arg("-xf")
        .arg(&archive)
        .args([
            "--strip-components",
            "2",
            "ffmpeg-9.1-essentials_build/bin/ffmpeg.exe",
            "ffmpeg-9.1-essentials_build/bin/ffprobe.exe",
        ]);
    run(
        &mut tar,
        "FFmpeg",
        Some(Duration::from_secs(90)),
        check,
        ai_torch_runtime::discard_stdout,
    )?;
    verify(&staged.0, check)?;
    check()?;
    ai_torch_runtime::publish_environment(&staged, root.join("media-tools"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_packaged_versions_and_rejects_old_versions_and_other_programs() {
        assert_eq!(
            version("ffmpeg version 6.1.1-3ubuntu5", "ffmpeg").as_deref(),
            Some("6.1.1-3ubuntu5")
        );
        assert_eq!(version("ffmpeg version 5.1.9", "ffmpeg"), None);
        assert_eq!(version("ffprobe version 9.1", "ffmpeg"), None);
    }

    #[test]
    #[cfg(windows)]
    #[ignore = "downloads the pinned FFmpeg archive into an isolated profile"]
    fn installs_verified_windows_tools_into_clean_profile() {
        let root = crate::semantic_model::Scratch::new(&std::env::temp_dir()).unwrap();
        let cancelled = install_windows(&root.0, &|| Err("cancelled".into()), |_, _, _| {});
        assert_eq!(cancelled.unwrap_err(), "cancelled");
        assert!(!root.0.join("media-tools").exists());
        install_windows(&root.0, &|| Ok(()), |_, _, _| {}).unwrap();
        let build = verify(&root.0.join("media-tools"), &|| Ok(())).unwrap();
        assert!(build.starts_with("9.1-"));
    }
}

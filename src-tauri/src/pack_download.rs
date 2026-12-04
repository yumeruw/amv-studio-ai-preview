use crate::{export_process::run, external_process::background_command};
use sha2::{Digest, Sha256};
use std::{
    ffi::OsStr,
    fs::{self, File, OpenOptions},
    io::Read,
    path::Path,
    time::{Duration, Instant},
};

pub(crate) fn verify(
    path: &Path,
    bytes: u64,
    sha256: &str,
    check: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    if !fs::symlink_metadata(path).is_ok_and(|entry| entry.is_file() && entry.len() == bytes) {
        return Err("packSizeMismatch".into());
    }
    let mut input = File::open(path)
        .map_err(|error| error.to_string())?
        .take(bytes + 1);
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 1024 * 1024];
    loop {
        check()?;
        let length = input.read(&mut buffer).map_err(|error| error.to_string())?;
        if length == 0 {
            break;
        }
        hash.update(&buffer[..length]);
    }
    if input.limit() != 1 || format!("{:x}", hash.finalize()) != sha256 {
        return Err("packCorrupt".into());
    }
    Ok(())
}

/// Keep interrupted payloads under their pinned digest, separate from installed packs.
/// The caller receives a private copy and verifies or executes only complete payloads.
pub(crate) fn fetch(
    cache: &Path,
    curl: impl AsRef<OsStr>,
    url: &str,
    destination: &Path,
    integrity: (u64, &str),
    timeout: Duration,
    check: &impl Fn() -> Result<(), String>,
    report: impl Fn(&'static str, u64),
) -> Result<(), String> {
    let (bytes, sha256) = integrity;
    check()?;
    fs::create_dir_all(cache).map_err(|error| error.to_string())?;
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(cache.join(format!("{sha256}.lock")))
        .map_err(|error| error.to_string())?;
    lock.try_lock().map_err(|error| error.to_string())?;
    let partial = cache.join(format!("{sha256}.download"));
    let size = |path: &Path| fs::metadata(path).map_or(0, |entry| entry.len());
    if let Ok(entry) = fs::symlink_metadata(&partial) {
        if !entry.is_file() {
            return Err("packInvalidDownloadPath".into());
        }
        if entry.len() >= bytes {
            report("verify", 0);
            match verify(&partial, bytes, sha256, check) {
                Ok(()) => return stage(&partial, destination),
                Err(_) => {
                    check()?;
                    fs::remove_file(&partial).map_err(|error| error.to_string())?;
                }
            }
        }
    }
    let download = |resume: bool| {
        let mut command = background_command(curl.as_ref());
        command.args([
            "-q",
            "--fail",
            "--silent",
            "--show-error",
            "--location",
            "--proto",
            "=https",
            "--proto-redir",
            "=https",
        ]);
        if resume {
            command.args(["--continue-at", "-"]);
        }
        command
            .arg("--max-filesize")
            .arg(bytes.to_string())
            .arg("--output")
            .arg(&partial)
            .arg(url);
        let mut previous = None;
        let mut last = Instant::now();
        run(
            &mut command,
            "Pack download",
            Some(timeout),
            || {
                check()?;
                let current = size(&partial);
                if current > bytes {
                    return Err("packSizeMismatch".into());
                }
                if previous.is_none()
                    || (previous != Some(current) && last.elapsed() >= Duration::from_millis(250))
                {
                    last = Instant::now();
                    previous = Some(current);
                    report("download", current);
                }
                Ok(())
            },
            crate::ai_torch_runtime::discard_stdout,
        )
    };
    if let Err(error) = download(size(&partial) > 0) {
        check()?;
        // Some servers reject byte ranges. Retain the partial file on other errors.
        if error.contains("curl: (33)") {
            download(false)?;
        } else {
            return Err(error);
        }
    }
    report("download", size(&partial));
    report("verify", 0);
    verify(&partial, bytes, sha256, check)?;
    stage(&partial, destination)
}

pub(crate) fn stage(from: &Path, to: &Path) -> Result<(), String> {
    fs::hard_link(from, to)
        .or_else(|_| fs::copy(from, to).map(|_| ()))
        .map_err(|error| error.to_string())
}

pub(crate) fn forget(cache: &Path, sha256: &str) {
    if let Ok(lock) = OpenOptions::new()
        .write(true)
        .open(cache.join(format!("{sha256}.lock")))
    {
        if lock.try_lock().is_ok() {
            let _ = fs::remove_file(cache.join(format!("{sha256}.download")));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interrupted_payload_is_retained_and_complete_payload_is_reused_offline() {
        let root = crate::semantic_model::Scratch::new(&std::env::temp_dir()).unwrap();
        let digest = format!("{:x}", Sha256::digest(b"verified payload"));
        let partial = root.0.join(format!("{digest}.download"));
        let destination = root.0.join("staged");
        let download = |check: &dyn Fn() -> Result<(), String>| {
            fetch(
                &root.0,
                root.0.join("no-curl"),
                "https://invalid.invalid/pack",
                &destination,
                (16, &digest),
                Duration::from_secs(1),
                &check,
                |_, _| {},
            )
        };
        fs::write(&partial, b"verified").unwrap();
        assert!(download(&|| Err("cancelled".into())).is_err());
        assert_eq!(fs::read(&partial).unwrap(), b"verified");
        assert!(!destination.exists());
        fs::write(&partial, b"verified payload").unwrap();
        download(&|| Ok(())).unwrap();
        assert_eq!(fs::read(&destination).unwrap(), b"verified payload");
        forget(&root.0, &digest);
        assert!(!partial.exists());
        assert!(destination.exists());
    }

    #[test]
    fn corrupt_complete_payload_is_never_staged() {
        let root = crate::semantic_model::Scratch::new(&std::env::temp_dir()).unwrap();
        let digest = format!("{:x}", Sha256::digest(b"good"));
        let partial = root.0.join(format!("{digest}.download"));
        let destination = root.0.join("staged");
        fs::write(&partial, b"evil").unwrap();
        assert!(
            fetch(
                &root.0,
                root.0.join("no-curl"),
                "https://invalid.invalid/pack",
                &destination,
                (4, &digest),
                Duration::from_secs(1),
                &|| Ok(()),
                |_, _| {}
            )
            .is_err()
        );
        assert!(!partial.exists());
        assert!(!destination.exists());
    }
}

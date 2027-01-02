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
    verify_with_progress(path, bytes, sha256, check, |_| {})
}

pub(crate) fn verify_with_progress(
    path: &Path,
    bytes: u64,
    sha256: &str,
    check: &impl Fn() -> Result<(), String>,
    report: impl Fn(u64),
) -> Result<(), String> {
    check()?;
    if !fs::symlink_metadata(path).is_ok_and(|entry| entry.is_file() && entry.len() == bytes) {
        return Err("packSizeMismatch".into());
    }
    let mut input = File::open(path)
        .map_err(|error| error.to_string())?
        .take(bytes + 1);
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 1024 * 1024];
    report(0);
    let mut last = Instant::now();
    loop {
        check()?;
        let length = input.read(&mut buffer).map_err(|error| error.to_string())?;
        if length == 0 {
            break;
        }
        hash.update(&buffer[..length]);
        if input.limit() > 1 && last.elapsed() >= Duration::from_millis(250) {
            report(bytes + 1 - input.limit());
            last = Instant::now();
        }
    }
    if input.limit() != 1 || format!("{:x}", hash.finalize()) != sha256 {
        return Err("packCorrupt".into());
    }
    report(bytes);
    check()
}

// On Linux, another thread starting a child can duplicate the descriptor
// between fork and exec. Closing our handle alone may leave the lock held
// when the installer immediately tries to discard the completed download.
struct PayloadLock(File);

impl PayloadLock {
    fn acquire(cache: &Path, digest: &str, create: bool) -> std::io::Result<Self> {
        let file = OpenOptions::new()
            .create(create)
            .truncate(false)
            .write(true)
            .open(cache.join(format!("{digest}.lock")))?;
        file.try_lock()?;
        Ok(Self(file))
    }
}

impl Drop for PayloadLock {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

pub(crate) struct Package<'a> {
    pub(crate) url: &'a str,
    pub(crate) bytes: u64,
    pub(crate) sha256: &'a str,
    pub(crate) timeout: Duration,
}

/// Keep interrupted payloads under their pinned digest, separate from installed packs.
/// The caller receives only complete payloads after verification.
pub(crate) fn fetch(
    cache: &Path,
    curl: impl AsRef<OsStr>,
    destination: &Path,
    package: Package<'_>,
    check: &impl Fn() -> Result<(), String>,
    report: impl Fn(&'static str, u64),
) -> Result<(), String> {
    let Package {
        url,
        bytes,
        sha256,
        timeout,
    } = package;
    check()?;
    fs::create_dir_all(cache).map_err(|error| error.to_string())?;
    let _lock = PayloadLock::acquire(cache, sha256, true).map_err(|error| error.to_string())?;
    let partial = cache.join(format!("{sha256}.download"));
    let size = |path: &Path| fs::metadata(path).map_or(0, |entry| entry.len());
    let verify_partial = || {
        verify_with_progress(&partial, bytes, sha256, check, |done| {
            report("verify", done);
        })
    };
    if let Ok(entry) = fs::symlink_metadata(&partial) {
        if !entry.is_file() {
            return Err("packInvalidDownloadPath".into());
        }
        if entry.len() >= bytes {
            match verify_partial() {
                Ok(()) => return stage(&partial, destination),
                Err(error) if matches!(error.as_str(), "packCorrupt" | "packSizeMismatch") => {
                    check()?;
                    fs::remove_file(&partial).map_err(|error| error.to_string())?;
                }
                Err(error) => return Err(error),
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
            // Leave resumable bytes in place instead of waiting for the
            // entire package deadline on a dead connection.
            "--connect-timeout",
            "30",
            "--speed-limit",
            "1",
            "--speed-time",
            "90",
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
    verify_partial()?;
    stage(&partial, destination)
}

pub(crate) fn stage(from: &Path, to: &Path) -> Result<(), String> {
    match fs::hard_link(from, to) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(e.to_string()),
        Err(_) => copy_new(from, to).map_err(|e| e.to_string()),
    }
}

// Keep the same no-overwrite guarantee when the filesystem cannot link files.
fn copy_new(from: &Path, to: &Path) -> std::io::Result<()> {
    let parent = to.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    let mut source = File::open(from)?;
    let mut copy = tempfile::NamedTempFile::new_in(parent)?;
    std::io::copy(&mut source, &mut copy)?;
    copy.persist_noclobber(to)?;
    Ok(())
}

pub(crate) fn forget(cache: &Path, sha256: &str) {
    if let Ok(_lock) = PayloadLock::acquire(cache, sha256, false) {
        let _ = fs::remove_file(cache.join(format!("{sha256}.download")));
    }
}

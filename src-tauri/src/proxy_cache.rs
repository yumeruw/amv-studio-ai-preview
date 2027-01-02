use super::{ExportControl, fs, render_video_proxy};
use crate::{
    ProjectSessions, canonical_video_preview_path, normalized_path_key, read_limited_file,
};
use serde::{Deserialize, Serialize};
use std::fs::{File, OpenOptions};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

// Bump when the encoding parameters or validation contract change.
const PROFILE: &str = "proxy-v2";
const DEFAULT_LIMIT: u64 = 2 * 1024 * 1024 * 1024;
const RECEIPT: &str = "proxy.json";
const MEDIA: &str = "render.mp4";

#[derive(Debug, PartialEq, Serialize, Deserialize)]
struct SourceVersion {
    path: String,
    bytes: u64,
    modified: String,
    profile: String,
}

impl SourceVersion {
    fn read(path: &Path, height: u16) -> Result<Self, String> {
        let metadata = fs::metadata(path).map_err(|e| e.to_string())?;
        Ok(Self {
            path: normalized_path_key(path),
            bytes: metadata.len(),
            modified: format!("{:?}", metadata.modified().map_err(|e| e.to_string())?),
            profile: if height == 720 {
                PROFILE.into()
            } else {
                format!("{PROFILE}-{height}p")
            },
        })
    }
}

#[derive(Serialize, Deserialize)]
struct Receipt {
    source: SourceVersion,
    bytes: u64,
    checksum: u64,
}

const HASH_SEED: u64 = 0xcbf29ce484222325;

fn hash_bytes(hash: u64, bytes: &[u8]) -> u64 {
    bytes.iter().fold(hash, |acc, byte| {
        (acc ^ u64::from(*byte)).wrapping_mul(0x100000001b3)
    })
}

fn checksum(path: &Path, control: &ExportControl) -> Result<u64, String> {
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let mut buffer = [0; 65536];
    let mut hash = HASH_SEED;
    loop {
        control.check()?;
        let count = file.read(&mut buffer).map_err(|e| e.to_string())?;
        if count == 0 {
            return Ok(hash);
        }
        hash = hash_bytes(hash, &buffer[..count]);
    }
}

fn owned_directory(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_dir())
        && fs::canonicalize(path).is_ok_and(|resolved| resolved == path)
}

fn regular_size(path: &Path) -> Option<u64> {
    crate::owned_storage::file_size(path)
}

fn remove_entry(path: &Path) -> std::io::Result<()> {
    // Only remove files created by this cache. Never traverse a directory link.
    if !owned_directory(path) {
        return Err(std::io::Error::other("Dossier de proxy non reconnu"));
    }
    let directory = same_file::Handle::from_path(path)?;
    let mut files = Vec::new();
    for item in fs::read_dir(path)? {
        let item = item?;
        let name = item.file_name();
        let name = name.to_string_lossy();
        let timestamp_temp = name
            .strip_prefix(".amv-times-")
            .is_some_and(|id| Uuid::parse_str(id).is_ok());
        if !(matches!(name.as_ref(), MEDIA | RECEIPT) || timestamp_temp)
            || regular_size(&item.path()).is_none()
        {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        files.push((item.path(), same_file::Handle::from_path(item.path())?));
    }
    // Validate the entire entry before removing anything, then check that
    // each name still refers to the same file immediately before removal.
    for (file, original) in files {
        if !owned_directory(path)
            || same_file::Handle::from_path(path)? != directory
            || regular_size(&file).is_none()
            || same_file::Handle::from_path(&file)? != original
        {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        fs::remove_file(file)?;
    }
    if !owned_directory(path) || same_file::Handle::from_path(path)? != directory {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    fs::remove_dir(path)
}

#[cfg(target_os = "linux")]
impl Drop for ProjectSessions {
    fn drop(&mut self) {
        // A child between fork and exec can briefly share the open file
        // description. Release the lock when its actual owner goes away.
        if let Ok(Some(lock)) = self.proxy_cache_lock.get_mut() {
            let _ = lock.unlock();
        }
    }
}

fn lock_cache(sessions: &ProjectSessions, directory: &Path) -> Result<(), String> {
    let mut owner = sessions
        .proxy_cache_lock
        .lock()
        .map_err(|e| e.to_string())?;
    if owner.is_some() {
        return Ok(());
    }
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(directory.join("cache.lock"))
        .map_err(|e| e.to_string())?;
    lock.try_lock()
        .map_err(|e| format!("Cache de proxies indisponible : {e}"))?;
    for entry in fs::read_dir(directory)
        .map_err(|e| e.to_string())?
        .flatten()
    {
        if entry
            .file_name()
            .to_str()
            .and_then(|name| name.strip_prefix(".amv-export-"))
            .is_some_and(|id| Uuid::parse_str(id).is_ok())
        {
            let _ = remove_entry(&entry.path());
        }
    }
    *owner = Some(lock);
    Ok(())
}

pub(super) fn prune(
    directory: &Path,
    extra: u64,
    limit: u64,
    protected: impl Fn(&Path) -> bool,
) -> Result<(), String> {
    let mut entries = Vec::new();
    let mut total = extra;
    for entry in fs::read_dir(directory)
        .map_err(|e| e.to_string())?
        .flatten()
    {
        let name = entry.file_name();
        let valid_name = name
            .to_str()
            .and_then(|name| name.rsplit_once('-'))
            .is_some_and(|(version, key)| {
                version
                    .strip_prefix("proxy-v")
                    .is_some_and(|v| v.parse::<u32>().is_ok())
                    && key.len() == 16
                    && key.bytes().all(|c| c.is_ascii_hexdigit())
            });
        if !valid_name || !owned_directory(&entry.path()) {
            continue;
        }
        let path = entry.path();
        let receipt = path.join(RECEIPT);
        let size = regular_size(&path.join(MEDIA))
            .unwrap_or(0)
            .saturating_add(regular_size(&receipt).unwrap_or(0));
        total = total.saturating_add(size);
        if !protected(&path) {
            let age = fs::symlink_metadata(receipt)
                .and_then(|m| m.modified())
                .unwrap_or(UNIX_EPOCH);
            entries.push((age, path, size));
        }
    }
    entries.sort_unstable();
    for (_, path, size) in entries {
        if total <= limit {
            break;
        }
        remove_entry(&path).map_err(|e| format!("Nettoyage des proxies impossible : {e}"))?;
        total -= size;
    }
    if total <= limit {
        Ok(())
    } else {
        Err("Espace insuffisant dans le cache de proxies. Les proxies des sessions ouvertes restent protégés.".into())
    }
}

pub(super) fn get_or_generate(
    sessions: &ProjectSessions,
    session_id: &str,
    source: &Path,
    directory: &Path,
    control: &ExportControl,
    height: u16,
) -> Result<PathBuf, String> {
    control.check()?;
    if !sessions
        .sessions
        .lock()
        .map_err(|e| e.to_string())?
        .contains_key(session_id)
    {
        return Err("Session de projet inconnue.".into());
    }
    let source = canonical_video_preview_path(source)?;
    if source.starts_with(directory) {
        return Err("Un proxy ne peut pas servir de média source dans son propre cache.".into());
    }
    let version = SourceVersion::read(&source, height)?;
    let identity = serde_json::to_vec(&version).map_err(|e| e.to_string())?;
    let entry = directory.join(format!(
        "{PROFILE}-{:016x}",
        hash_bytes(HASH_SEED, &identity)
    ));
    let media = entry.join(MEDIA);
    let receipt_path = entry.join(RECEIPT);
    // The existing export reservation serializes proxy jobs in this process.
    // Holding this lock for the process lifetime also protects other instances.
    lock_cache(sessions, directory)?;
    let cached = owned_directory(&entry)
        && regular_size(&receipt_path).is_some()
        && read_limited_file(&receipt_path, 65536)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Receipt>(&bytes).ok())
            .is_some_and(|receipt| {
                receipt.source == version
                    && receipt.bytes > 0
                    && regular_size(&media) == Some(receipt.bytes)
                    && checksum(&media, control).is_ok_and(|hash| hash == receipt.checksum)
            });
    control.check()?;
    if !cached && fs::symlink_metadata(&entry).is_ok() {
        let active = sessions.sessions.lock().map_err(|e| e.to_string())?;
        if active
            .values()
            .any(|session| session.proxies.contains(&entry))
        {
            return Err("Le proxy invalide est encore réservé par une session ouverte.".into());
        }
        remove_entry(&entry).map_err(|e| e.to_string())?;
    }
    let mut pending = None;
    if !cached {
        let temporary = render_video_proxy(&source, directory, control, height)?;
        let path = temporary.mp4();
        let receipt = Receipt {
            source: SourceVersion::read(&source, height)?,
            bytes: regular_size(&path).ok_or("Proxy temporaire introuvable.")?,
            checksum: checksum(&path, control)?,
        };
        if receipt.source != version {
            return Err("La source a changé pendant la génération du proxy.".into());
        }
        let data = serde_json::to_vec(&receipt).map_err(|e| e.to_string())?;
        fs::write(temporary.0.join(RECEIPT), &data).map_err(|e| e.to_string())?;
        pending = Some((temporary, receipt.bytes.saturating_add(data.len() as u64)));
    }
    let mut active = sessions.sessions.lock().map_err(|e| e.to_string())?;
    if !active.contains_key(session_id) {
        return Err("La session a été fermée pendant la préparation du proxy.".into());
    }
    control.check()?;
    if SourceVersion::read(&source, height)? != version {
        return Err("La source a changé pendant la préparation du proxy.".into());
    }
    if let Some((temporary, size)) = pending {
        let limit = std::env::var("AMV_PROXY_CACHE_BYTES")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(DEFAULT_LIMIT);
        if size > limit {
            return Err("Le proxy dépasse la limite du cache.".into());
        }
        prune(directory, size, limit, |path| {
            active
                .values()
                .any(|session| session.proxies.contains(path))
        })?;
        control.begin_publication()?;
        fs::rename(&temporary.0, &entry)
            .map_err(|e| format!("Publication du proxy impossible : {e}"))?;
    } else {
        control.begin_publication()?;
        if let Ok(file) = OpenOptions::new().write(true).open(&receipt_path) {
            let _ = file.set_modified(SystemTime::now());
        }
    }
    active.get_mut(session_id).unwrap().proxies.insert(entry);
    Ok(media)
}

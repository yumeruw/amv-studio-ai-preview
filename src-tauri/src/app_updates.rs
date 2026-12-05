use std::fs::{File, OpenOptions};
use std::io::Write;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use reqwest::{Url, redirect::Policy};
use serde::Serialize;
use tauri::{Manager, Runtime, WebviewWindow, ipc::Channel, utils::config::BundleType};
use tauri_plugin_updater::{Error, Update, UpdaterBuilder, UpdaterExt};
use tokio::sync::oneshot;

const RELEASES: &str = "https://github.com/yumeruw/amv-studio-ai-preview/releases/download/";
const FEED: &str =
    "https://github.com/yumeruw/amv-studio-ai-preview/releases/download/updater-alpha/alpha.json";

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Package {
    Nsis,
    Msi,
    AppImage,
    Deb,
}

impl Package {
    fn current(window: &WebviewWindow) -> Option<Self> {
        if !cfg!(target_arch = "x86_64") {
            return None;
        }
        // The markers come from the packaged executable, not from IPC or the manifest.
        match tauri::utils::platform::bundle_type()? {
            BundleType::Nsis => Some(Self::Nsis),
            BundleType::Msi => Some(Self::Msi),
            BundleType::AppImage if running_appimage(window) => Some(Self::AppImage),
            BundleType::Deb => Some(Self::Deb),
            _ => None,
        }
    }

    fn target(self) -> &'static str {
        match self {
            Self::Nsis => "windows-x86_64-nsis",
            Self::Msi => "windows-x86_64-msi",
            Self::AppImage => "linux-x86_64-appimage",
            Self::Deb => "linux-x86_64-deb",
        }
    }

    fn suffix(self) -> &'static str {
        match self {
            Self::Nsis => "x64-setup.exe",
            Self::Msi => "x64_en-US.msi",
            Self::AppImage => "amd64.AppImage",
            Self::Deb => "amd64.deb",
        }
    }

    fn accepts(self, bytes: &[u8]) -> bool {
        match self {
            Self::Nsis => bytes.starts_with(b"MZ"),
            Self::Msi => bytes.starts_with(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"),
            Self::AppImage => {
                bytes.starts_with(b"\x7fELF\x02\x01")
                    && bytes.get(8..11) == Some(b"AI\x02")
                    && bytes.get(18..20) == Some(b"\x3e\x00")
            }
            Self::Deb => bytes.starts_with(b"!<arch>\ndebian-binary"),
        }
    }
}

fn running_appimage(_window: &WebviewWindow) -> bool {
    #[cfg(target_os = "linux")]
    return _window.env().appimage.as_ref().is_some_and(|path| {
        let path = std::path::Path::new(path);
        path.is_absolute() && path.symlink_metadata().is_ok_and(|info| info.is_file())
    });
    #[cfg(not(target_os = "linux"))]
    false
}

#[derive(Default)]
pub(crate) struct AppUpdates {
    operations: tokio::sync::Mutex<()>,
    pending: Mutex<Option<Candidate>>,
    cancel: Mutex<Option<oneshot::Sender<()>>>,
    lifecycle: Arc<Mutex<Lifecycle>>,
    profile_lock: Mutex<Option<Arc<File>>>,
}

struct Candidate {
    update: Update,
    package: Package,
    bytes: Option<Vec<u8>>,
}

#[derive(Default)]
struct Lifecycle {
    active_jobs: usize,
    installing: bool,
}

pub(crate) struct WorkGuard(Arc<Mutex<Lifecycle>>);

impl Drop for WorkGuard {
    fn drop(&mut self) {
        self.0.lock().unwrap().active_jobs -= 1;
    }
}

struct InstallGuard {
    lifecycle: Option<Arc<Mutex<Lifecycle>>>,
    profile: Option<Arc<File>>,
}

impl InstallGuard {
    fn restarting(mut self) {
        // AppUpdates owns the file until this process exits.
        self.lifecycle = None;
        self.profile = None;
    }
}

impl Drop for InstallGuard {
    fn drop(&mut self) {
        if let Some(lifecycle) = &self.lifecycle {
            if let Some(file) = &self.profile {
                let _ = file.unlock();
                let _ = file.lock_shared();
            }
            lifecycle.lock().unwrap().installing = false;
        }
    }
}

impl AppUpdates {
    pub(crate) fn register_profile(window: &WebviewWindow) {
        if !has_update_key(window) || Package::current(window).is_none() {
            return;
        }
        let open = || -> Result<File, String> {
            let directory = crate::test_paths::dir(window.app_handle(), "local-data")?;
            std::fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
            let file = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(directory.join("updater-instances.lock"))
                .map_err(|error| error.to_string())?;
            file.lock_shared().map_err(|error| error.to_string())?;
            Ok(file)
        };
        if let Ok(file) = open() {
            *window.state::<Self>().profile_lock.lock().unwrap() = Some(Arc::new(file));
        }
    }

    pub(crate) fn begin_work(app: &tauri::AppHandle) -> Result<WorkGuard, String> {
        app.state::<Self>().start_work()
    }

    fn start_work(&self) -> Result<WorkGuard, String> {
        let mut lifecycle = self.lifecycle.lock().unwrap();
        if lifecycle.installing {
            return Err("update_busy".into());
        }
        lifecycle.active_jobs += 1;
        Ok(WorkGuard(self.lifecycle.clone()))
    }

    fn begin_install(
        &self,
        sessions: &crate::ProjectSessions,
    ) -> Result<InstallGuard, &'static str> {
        let mut lifecycle = self.lifecycle.lock().unwrap();
        if lifecycle.installing || lifecycle.active_jobs != 0 {
            return Err("update_busy");
        }
        if !sessions
            .sessions
            .lock()
            .map_err(|_| "update_busy")?
            .is_empty()
        {
            return Err("update_project_open");
        }
        let profile = self.profile_lock.lock().unwrap().clone();
        if let Some(file) = &profile {
            // Each running instance holds a shared lock. Briefly release ours to try for exclusive
            // access, then restore it when the upgrade cannot start or the installer fails.
            file.unlock().map_err(|_| "update_busy")?;
            if file.try_lock().is_err() {
                file.lock_shared().map_err(|_| "update_busy")?;
                return Err("update_other_instance");
            }
        }
        lifecycle.installing = true;
        Ok(InstallGuard {
            lifecycle: Some(self.lifecycle.clone()),
            profile,
        })
    }

    pub(crate) fn installing(&self) -> bool {
        self.lifecycle.lock().unwrap().installing
    }
}

fn main_window(window: &WebviewWindow) -> Result<(), &'static str> {
    if window.label() == "main" {
        return Ok(());
    }
    Err("update_unavailable")
}

fn has_update_key(window: &WebviewWindow) -> bool {
    window
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|value| {
            serde_json::from_value::<tauri_plugin_updater::Config>(value.clone()).ok()
        })
        .is_some_and(|config| {
            !config.pubkey.is_empty()
                && config.require_signed_version
                && !config.dangerous_insecure_transport_protocol
                && !config.dangerous_accept_invalid_certs
                && !config.dangerous_accept_invalid_hostnames
        })
}

fn secure_url(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
}

fn asset_url(url: &Url, version: &str, package: Package) -> bool {
    if !secure_url(url) || url.query().is_some() {
        return false;
    }
    let expected_tag_prefix = format!("v{version}-alpha.");
    let Some((tag, filename)) = url
        .as_str()
        .strip_prefix(RELEASES)
        .and_then(|path| path.split_once('/'))
    else {
        return false;
    };
    let Some(iteration) = tag.strip_prefix(&expected_tag_prefix) else {
        return false;
    };
    iteration
        .parse::<u32>()
        .is_ok_and(|number| number > 0 && iteration == number.to_string())
        && filename == format!("amv-studio-ai_{version}_{}", package.suffix())
}

fn release_redirects() -> Policy {
    Policy::custom(|redirect| {
        if allowed_release_redirect(redirect.url(), redirect.previous().len()) {
            redirect.follow()
        } else {
            redirect.error("AMV update redirect outside the GitHub release asset service")
        }
    })
}

fn allowed_release_redirect(url: &Url, previous: usize) -> bool {
    previous == 1
        && secure_url(url)
        && matches!(
            url.host_str(),
            Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com")
        )
        && url
            .path_segments()
            .and_then(|mut segments| segments.next())
            .is_some_and(|segment| {
                segment == "github-production-release-asset"
                    || segment == "github-production-release-asset-2e65be"
            })
}

fn checked_updater<R: Runtime>(app: &impl Manager<R>, package: Package) -> UpdaterBuilder {
    app.updater_builder()
        .target(package.target())
        .version_comparator(|current, release| {
            release.version.pre.is_empty()
                && release.version.build.is_empty()
                && release.version.cmp_precedence(&current).is_gt()
        })
}

fn error_code(error: Error) -> &'static str {
    match error {
        Error::Minisign(_)
        | Error::Base64(_)
        | Error::SignatureUtf8(_)
        | Error::SignedVersionMismatch { .. }
        | Error::MissingSignedVersion => "update_signature",
        Error::TargetNotFound(_) | Error::TargetsNotFound(_) | Error::InvalidUpdaterFormat => {
            "update_incompatible"
        }
        Error::Reqwest(_) | Error::Network(_) => "update_connection",
        Error::ReleaseNotFound => "update_feed",
        _ => "update_failed",
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateStatus {
    installed: String,
    package: Option<Package>,
}

#[tauri::command]
pub(crate) fn app_update_status(window: WebviewWindow) -> Result<UpdateStatus, &'static str> {
    main_window(&window)?;
    Ok(UpdateStatus {
        installed: window.package_info().version.to_string(),
        package: window
            .state::<AppUpdates>()
            .profile_lock
            .lock()
            .unwrap()
            .is_some()
            .then(|| Package::current(&window))
            .flatten(),
    })
}

#[derive(Serialize)]
pub(crate) struct UpdateOffer {
    version: String,
    notes: String,
    notes_fr: Option<String>,
}

#[tauri::command]
pub(crate) async fn check_app_update(
    window: WebviewWindow,
) -> Result<Option<UpdateOffer>, &'static str> {
    let package = app_update_status(window.clone())?
        .package
        .ok_or("update_unavailable")?;
    let state = window.state::<AppUpdates>();
    let _operation = state.operations.try_lock().map_err(|_| "update_busy")?;
    let builder = checked_updater(&window, package)
        .endpoints(vec![FEED.parse().expect("valid compiled update URL")])
        .map_err(error_code)?
        .configure_client(|client| {
            client
                .https_only(true)
                .redirect(release_redirects())
                .connect_timeout(Duration::from_secs(8))
                .read_timeout(Duration::from_secs(15))
        })
        .timeout(Duration::from_secs(20));
    #[cfg(windows)]
    let builder = builder.on_before_exit({
        let app = window.app_handle().clone();
        // Tauri exits immediately after launching the Windows installer. Release idle workers
        // without hiding the window first, so an installer launch failure can be reported.
        move || crate::retire_idle_workers(&app)
    });
    *state.pending.lock().unwrap() = None;
    let Some(mut update) = builder
        .build()
        .map_err(error_code)?
        .check()
        .await
        .map_err(error_code)?
    else {
        return Ok(None);
    };
    if !asset_url(&update.download_url, &update.version, package) {
        return Err("update_incompatible");
    }
    if update.signature.trim().is_empty() {
        return Err("update_signature");
    }
    update.timeout = Some(Duration::from_secs(20 * 60));
    let offer = UpdateOffer {
        version: update.version.clone(),
        notes: update
            .body
            .as_deref()
            .unwrap_or_default()
            .chars()
            .take(24_000)
            .collect(),
        notes_fr: update
            .raw_json
            .get("notes_fr")
            .and_then(|value| value.as_str())
            .map(|notes| notes.chars().take(24_000).collect()),
    };
    *state.pending.lock().unwrap() = Some(Candidate {
        update,
        package,
        bytes: None,
    });
    Ok(Some(offer))
}

#[derive(Serialize, Clone, Copy)]
#[serde(tag = "stage", rename_all = "lowercase")]
pub(crate) enum DownloadProgress {
    Downloading { received: u64, total: Option<u64> },
    Verifying,
}

#[tauri::command]
pub(crate) async fn download_app_update(
    window: WebviewWindow,
    progress: Channel<DownloadProgress>,
) -> Result<(), &'static str> {
    main_window(&window)?;
    let state = window.state::<AppUpdates>();
    let _operation = state.operations.try_lock().map_err(|_| "update_busy")?;
    let (update, package) = {
        let mut pending = state.pending.lock().unwrap();
        let candidate = pending.as_mut().ok_or("update_unavailable")?;
        candidate.bytes = None;
        (candidate.update.clone(), candidate.package)
    };
    let (sender, cancelled) = oneshot::channel();
    *state.cancel.lock().unwrap() = Some(sender);
    let _ = progress.send(DownloadProgress::Downloading {
        received: 0,
        total: None,
    });
    let mut received = 0u64;
    let mut last_progress = None::<Instant>;
    let download = update.download(
        |size, total| {
            received += size as u64;
            if last_progress.is_none_or(|last| last.elapsed() >= Duration::from_millis(100)) {
                last_progress = Some(Instant::now());
                let _ = progress.send(DownloadProgress::Downloading { received, total });
            }
        },
        || {
            let _ = progress.send(DownloadProgress::Verifying);
        },
    );
    let result = tokio::select! {
        biased;
        _ = cancelled => Err("update_cancelled"),
        result = download => result.map_err(error_code),
    };
    state.cancel.lock().unwrap().take();
    let bytes = result?;
    if !package.accepts(&bytes) {
        return Err("update_incompatible");
    }
    state
        .pending
        .lock()
        .unwrap()
        .as_mut()
        .ok_or("update_unavailable")?
        .bytes = Some(bytes);
    Ok(())
}

#[tauri::command]
pub(crate) fn cancel_app_update(window: WebviewWindow) -> Result<(), &'static str> {
    main_window(&window)?;
    if let Some(cancel) = window.state::<AppUpdates>().cancel.lock().unwrap().take() {
        let _ = cancel.send(());
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn apply_app_update(
    window: WebviewWindow,
) -> Result<Option<String>, &'static str> {
    main_window(&window)?;
    let app = window.app_handle().clone();
    let state = window.state::<AppUpdates>();
    let _operation = state.operations.try_lock().map_err(|_| "update_busy")?;
    // Saving a verified DEB to Downloads does not stop the app or run the package manager.
    let (update, package, bytes) = {
        let mut pending = state.pending.lock().unwrap();
        let candidate = pending.as_mut().ok_or("update_unavailable")?;
        (
            candidate.update.clone(),
            candidate.package,
            candidate.bytes.take().ok_or("update_unavailable")?,
        )
    };
    let guard = if package == Package::Deb {
        Ok(None)
    } else {
        state
            .begin_install(&app.state::<crate::ProjectSessions>())
            .map(Some)
    };
    let result = match guard {
        Ok(guard) => tauri::async_runtime::spawn_blocking(move || {
            let result = if package == Package::Deb {
                save_verified_deb(&app, &update, &bytes).map(Some)
            } else {
                install_verified_update(&app, package, &update, &bytes).map(|()| {
                    // Windows restarts through the original installer. AppImage restarts via Tauri.
                    if let Some(guard) = guard {
                        guard.restarting();
                    }
                    app.request_restart();
                    None
                })
            };
            (result, bytes)
        })
        .await
        .map_err(|_| "update_failed")?,
        Err(error) => (Err(error), bytes),
    };
    let (result, bytes) = result;
    if result.is_err() {
        state
            .pending
            .lock()
            .unwrap()
            .as_mut()
            .ok_or("update_unavailable")?
            .bytes = Some(bytes);
    }
    result
}

fn install_verified_update(
    _app: &tauri::AppHandle,
    _package: Package,
    update: &Update,
    bytes: &[u8],
) -> Result<(), &'static str> {
    #[cfg(target_os = "linux")]
    if _package == Package::AppImage {
        return install_appimage_atomically(_app, update, bytes);
    }
    update.install(bytes).map_err(error_code)
}

#[cfg(target_os = "linux")]
fn install_appimage_atomically(
    app: &tauri::AppHandle,
    update: &Update,
    bytes: &[u8],
) -> Result<(), &'static str> {
    use std::{fs, path::PathBuf};

    let installed = PathBuf::from(app.env().appimage.ok_or("update_incompatible")?);
    let io_error = |_| "update_failed";
    if !installed.is_absolute() || !installed.symlink_metadata().map_err(io_error)?.is_file() {
        return Err("update_incompatible");
    }
    let parent = installed.parent().ok_or("update_incompatible")?;
    let directory = File::open(parent).map_err(io_error)?;
    let staging = tempfile::Builder::new()
        .prefix(".amv-studio-ai-update-")
        .tempdir_in(parent)
        .map_err(io_error)?;
    let staged_appimage = staging.path().join("staged.AppImage");
    fs::copy(&installed, &staged_appimage).map_err(io_error)?;

    // Let Tauri verify and install onto the copy. Its AppImage installer writes in place, so
    // running it against the live path could leave a partial image after forced termination.
    let staged_update = checked_updater(app, Package::AppImage)
        .endpoints(vec![FEED.parse().expect("valid compiled update URL")])
        .map_err(error_code)?
        .executable_path(&staged_appimage)
        .build()
        .map_err(error_code)?
        .restore_update(update.raw_json.clone())
        .map_err(error_code)?
        .ok_or("update_incompatible")?;
    staged_update.install(bytes).map_err(error_code)?;
    File::open(&staged_appimage)
        .and_then(|file| file.sync_all())
        .map_err(io_error)?;
    fs::rename(&staged_appimage, &installed).map_err(io_error)?;
    // The replacement is already committed. Filesystems without directory fsync still get the
    // atomic rename, and the requester must restart into the committed version.
    let _ = directory.sync_all();
    Ok(())
}

fn save_verified_deb(
    app: &tauri::AppHandle,
    update: &Update,
    bytes: &[u8],
) -> Result<String, &'static str> {
    update.verify(bytes).map_err(error_code)?;
    let dir = app
        .path()
        .download_dir()
        .map_err(|_| "update_save_failed")?;
    let file = dir.join(format!("amv-studio-ai_{}_amd64.deb", update.version));
    let mut temp = tempfile::NamedTempFile::new_in(&dir).map_err(|_| "update_save_failed")?;
    temp.write_all(bytes)
        .and_then(|()| temp.as_file().sync_all())
        .map_err(|_| "update_save_failed")?;
    temp.persist_noclobber(&file).map_err(|error| {
        if error.error.kind() == std::io::ErrorKind::AlreadyExists {
            "update_file_exists"
        } else {
            "update_save_failed"
        }
    })?;
    Ok(file.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(target_os = "linux")]
    use serde_json::{Value, json};
    #[cfg(target_os = "linux")]
    use tauri::test::{MockRuntime, mock_builder, mock_context, noop_assets};

    #[cfg(target_os = "linux")]
    const PAYLOAD: &[u8] = b"amv updater QA payload";

    #[cfg(target_os = "linux")]
    fn fixture() -> Value {
        // Generated with the official CLI and two throwaway keys. Only public data is kept.
        serde_json::from_str(include_str!("../../tests/updater/signatures.json")).unwrap()
    }

    #[cfg(target_os = "linux")]
    fn test_app() -> tauri::App<MockRuntime> {
        let mut context = mock_context(noop_assets());
        context.package_info_mut().version = "0.2.0".parse().unwrap();
        context.config_mut().plugins.0.insert(
            "updater".into(),
            json!({
                "pubkey": fixture()["public_key"], "requireSignedVersion": true,
            }),
        );
        mock_builder()
            .manage(AppUpdates::default())
            .manage(crate::ProjectSessions::default())
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(context)
            .unwrap()
    }

    #[cfg(target_os = "linux")]
    fn release(version: &str, signature: &Value) -> Value {
        json!({"version": version, "platforms": {
            "windows-x86_64-nsis": {"url": format!("{RELEASES}v{version}-alpha.1/amv-studio-ai_{version}_x64-setup.exe"), "signature": signature}
        }})
    }

    #[test]
    fn release_url_requires_github_exact_version_channel_and_installer() {
        let url = |suffix: &str| format!("{RELEASES}{suffix}").parse::<Url>().unwrap();
        let nsis = url("v0.2.1-alpha.3/amv-studio-ai_0.2.1_x64-setup.exe");
        assert!(asset_url(&nsis, "0.2.1", Package::Nsis));
        assert!(!asset_url(&nsis, "0.2.1", Package::Msi));
        assert!(!asset_url(&nsis, "0.2.2", Package::Nsis));
        assert!(!asset_url(
            &url("v0.2.1-beta.3/amv-studio-ai_0.2.1_x64-setup.exe"),
            "0.2.1",
            Package::Nsis
        ));
        for invalid in [
            nsis.as_str().replace("https:", "http:"),
            nsis.as_str()
                .replace("github.com", "github.com.example.com"),
            nsis.as_str().replace("github.com", "github.com:8443"),
            nsis.as_str().replace("github.com", "someone@github.com"),
            format!("{nsis}?raw=1"),
        ] {
            assert!(!asset_url(
                &invalid.parse().unwrap(),
                "0.2.1",
                Package::Nsis
            ));
        }
    }

    #[test]
    fn follows_only_one_https_redirect_to_the_github_release_asset_service() {
        let allowed: Url = "https://release-assets.githubusercontent.com/github-production-release-asset/123/asset?token=qa".parse().unwrap();
        assert!(allowed_release_redirect(&allowed, 1));
        assert!(!allowed_release_redirect(&allowed, 2));
        for invalid in [
            allowed.as_str().replace("https:", "http:"),
            allowed
                .as_str()
                .replace("githubusercontent.com", "githubusercontent.com.example"),
            allowed
                .as_str()
                .replace("/github-production-release-asset/", "/arbitrary/"),
        ] {
            assert!(!allowed_release_redirect(&invalid.parse().unwrap(), 1));
        }
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn tauri_verifies_artifact_signature_and_signed_version_before_installing() {
        let app = test_app();
        let updater = checked_updater(&app, Package::Nsis)
            .endpoints(vec![FEED.parse().unwrap()])
            .unwrap()
            .build()
            .unwrap();
        let data = fixture();
        let valid = updater
            .restore_update(release("0.2.1", &data["signed"]))
            .unwrap()
            .unwrap();
        assert!(valid.verify(PAYLOAD).is_ok());
        assert_eq!(
            error_code(valid.install(b"modified bytes").unwrap_err()),
            "update_signature"
        );
        for (version, signature) in [
            ("0.2.1", "wrong_key"),
            ("0.2.1", "unversioned"),
            ("0.2.2", "signed"),
        ] {
            let update = updater
                .restore_update(release(version, &data[signature]))
                .unwrap()
                .unwrap();
            assert_eq!(
                error_code(update.install(PAYLOAD).unwrap_err()),
                "update_signature"
            );
        }
        for version in ["0.1.9", "0.2.0", "0.2.0+build.2", "0.2.1-beta.1"] {
            assert!(
                updater
                    .restore_update(release(version, &data["signed"]))
                    .unwrap()
                    .is_none(),
                "{version}"
            );
        }
        assert!(matches!(
            checked_updater(&app, Package::Msi)
                .endpoints(vec![FEED.parse().unwrap()])
                .unwrap()
                .build()
                .unwrap()
                .restore_update(release("0.2.1", &data["signed"])),
            Err(Error::TargetNotFound(_))
        ));
    }

    #[test]
    fn installation_and_project_or_background_work_are_mutually_exclusive() {
        let state = AppUpdates::default();
        let sessions = crate::ProjectSessions::default();
        let project = crate::new_project_document(crate::CreateRequest {
            name: "Updater QA".into(),
            resolution: "1080p".into(),
            fps: 30.,
        })
        .unwrap();
        let project = crate::register_draft_session(&sessions, project).unwrap();
        assert!(matches!(
            state.begin_install(&sessions),
            Err("update_project_open")
        ));
        sessions
            .sessions
            .lock()
            .unwrap()
            .remove(&project.session_id);
        let job = state.start_work().unwrap();
        assert!(matches!(state.begin_install(&sessions), Err("update_busy")));
        drop(job);
        let installation = state.begin_install(&sessions).unwrap();
        assert!(state.start_work().is_err());
        drop(installation);
        assert!(state.start_work().is_ok());
    }

    #[test]
    fn another_process_using_the_profile_prevents_an_installation() {
        let state = AppUpdates::default();
        let sessions = crate::ProjectSessions::default();
        let fixture = tempfile::NamedTempFile::new().unwrap();
        let first = fixture.reopen().unwrap();
        let second = fixture.reopen().unwrap();
        first.lock_shared().unwrap();
        second.lock_shared().unwrap();
        *state.profile_lock.lock().unwrap() = Some(Arc::new(first));
        assert!(matches!(
            state.begin_install(&sessions),
            Err("update_other_instance")
        ));
        second.unlock().unwrap();
        let installing = state.begin_install(&sessions).unwrap();
        assert!(second.try_lock_shared().is_err());
        drop(installing);
        second.try_lock_shared().unwrap();
    }
}

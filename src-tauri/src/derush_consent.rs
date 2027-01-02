use serde::Serialize;
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{Mutex, atomic::AtomicBool, mpsc},
    time::Duration,
};
use tauri::{Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

#[derive(Clone, Serialize)]
pub(crate) struct ConsentRequest {
    locale: &'static str,
    import: bool,
    groups: BTreeMap<PathBuf, Vec<PathBuf>>,
}

struct PendingConsent {
    window: String,
    request: ConsentRequest,
    ready: Option<mpsc::SyncSender<()>>,
    decision: Option<mpsc::SyncSender<bool>>,
}

#[derive(Default)]
pub(crate) struct DerushConsent(Mutex<Option<PendingConsent>>);

fn group_sources(sources: &[PathBuf]) -> BTreeMap<PathBuf, Vec<PathBuf>> {
    let mut groups = BTreeMap::<_, Vec<_>>::new();
    for source in sources {
        if let (Some(folder), Some(name)) = (source.parent(), source.file_name()) {
            groups
                .entry(folder.to_path_buf())
                .or_default()
                .push(name.into());
        }
    }
    groups
}

pub(crate) fn confirm(
    parent: &WebviewWindow,
    french: bool,
    sources: &[PathBuf],
) -> Result<bool, String> {
    show_request(parent, french, sources, None)
}

pub(crate) fn confirm_import(
    parent: &WebviewWindow,
    french: bool,
    sources: &[PathBuf],
    cancelled: &AtomicBool,
) -> Result<bool, String> {
    show_request(parent, french, sources, Some(cancelled))
}

fn show_request(
    parent: &WebviewWindow,
    french: bool,
    sources: &[PathBuf],
    import_cancelled: Option<&AtomicBool>,
) -> Result<bool, String> {
    let groups = group_sources(sources);
    if groups.is_empty() || groups.values().map(Vec::len).sum::<usize>() != sources.len() {
        return Err("mediaPreviewDenied".into());
    }
    let app = parent.app_handle();
    let state = app.state::<DerushConsent>();
    // The requesting window cannot submit the decision for its own request.
    let label = format!("derush-consent-{}", uuid::Uuid::new_v4());
    let page = parent
        .url()
        .map_err(|error| error.to_string())?
        .join("/consent.html")
        .map_err(|error| error.to_string())?;
    let (ready, loaded) = mpsc::sync_channel(1);
    let (sender, receiver) = mpsc::sync_channel(1);
    let (locale, title) = if french {
        ("fr", "Autoriser les médias")
    } else {
        ("en", "Allow media access")
    };
    {
        let mut pending = state.0.lock().map_err(|error| error.to_string())?;
        if pending.is_some() {
            return Err("mediaPreviewDenied".into());
        }
        *pending = Some(PendingConsent {
            window: label.clone(),
            request: ConsentRequest {
                locale,
                groups,
                import: import_cancelled.is_some(),
            },
            ready: Some(ready),
            decision: Some(sender),
        });
    }
    let result = (|| {
        let dialog = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("consent.html".into()))
            .parent(parent)
            .map_err(|_| "mediaConsentUnavailable")?
            .title(title)
            .inner_size(520.0, 360.0)
            .resizable(false)
            .skip_taskbar(true)
            .devtools(false)
            .visible(false)
            .focused(false)
            .center()
            .on_navigation(move |url| *url == page)
            .build()
            .map_err(|_| "mediaConsentUnavailable")?;
        let closing = dialog.clone();
        dialog.on_window_event(move |event| {
            if matches!(
                event,
                WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
            ) {
                let _ = resolve_derush_consent(closing.clone(), false);
            }
        });
        // Keep the editor usable until the child has populated its controls.
        // Bound startup only. The user can review the files for as long as needed.
        let mut disabled = false;
        let accepted = (|| {
            wait_for_dialog(&loaded, Some(Duration::from_secs(10)), import_cancelled)?;
            parent
                .set_enabled(false)
                .map_err(|_| "mediaConsentUnavailable")?;
            disabled = true;
            {
                dialog.show().map_err(|_| "mediaConsentUnavailable")?;
                dialog.set_focus().map_err(|_| "mediaConsentUnavailable")?;
            }
            wait_for_dialog(&receiver, None, import_cancelled)
        })();
        let _ = dialog.destroy();
        if disabled {
            let _ = parent.set_enabled(true);
            let _ = parent.set_focus();
        }
        accepted
    })();
    state.0.lock().map_err(|error| error.to_string())?.take();
    result.map_err(str::to_string)
}

fn wait_for_dialog<T>(
    receiver: &mpsc::Receiver<T>,
    timeout: Option<Duration>,
    cancelled: Option<&AtomicBool>,
) -> Result<T, &'static str> {
    let start = std::time::Instant::now();
    loop {
        if cancelled.is_some_and(|flag| flag.load(std::sync::atomic::Ordering::Relaxed)) {
            return Err("cancelled");
        }
        let remaining = timeout.map(|limit| limit.saturating_sub(start.elapsed()));
        let interval = match (remaining, cancelled) {
            (None, None) => return receiver.recv().map_err(|_| "mediaConsentUnavailable"),
            (Some(left), None) => left,
            (left, Some(_)) => left
                .unwrap_or(Duration::MAX)
                .min(Duration::from_millis(100)),
        };
        match receiver.recv_timeout(interval) {
            Ok(value) => {
                if cancelled.is_some_and(|flag| flag.load(std::sync::atomic::Ordering::Relaxed)) {
                    return Err("cancelled");
                }
                return Ok(value);
            }
            Err(mpsc::RecvTimeoutError::Timeout)
                if timeout.is_none_or(|limit| start.elapsed() < limit) => {}
            Err(_) => return Err("mediaConsentUnavailable"),
        }
    }
}

#[tauri::command]
pub(crate) fn read_derush_consent(window: WebviewWindow) -> Result<ConsentRequest, String> {
    let state = window.state::<DerushConsent>();
    let pending = state.0.lock().map_err(|error| error.to_string())?;
    pending
        .as_ref()
        .filter(|request| request.window == window.label())
        .map(|request| request.request.clone())
        .ok_or_else(|| "mediaPreviewDenied".into())
}

#[tauri::command]
pub(crate) fn derush_consent_ready(window: WebviewWindow) -> Result<(), String> {
    let state = window.state::<DerushConsent>();
    let mut pending = state.0.lock().map_err(|error| error.to_string())?;
    let ready = pending
        .as_mut()
        .filter(|request| request.window == window.label() && request.decision.is_some())
        .and_then(|request| request.ready.take())
        .ok_or("mediaPreviewDenied")?;
    ready.send(()).map_err(|_| "mediaConsentUnavailable".into())
}

#[tauri::command]
pub(crate) fn resolve_derush_consent(window: WebviewWindow, allow: bool) -> Result<(), String> {
    let state = window.state::<DerushConsent>();
    let mut pending = state.0.lock().map_err(|error| error.to_string())?;
    let request = pending
        .as_mut()
        .filter(|request| request.window == window.label())
        .ok_or("mediaPreviewDenied")?;
    if allow && request.ready.is_some() {
        return Err("mediaPreviewDenied".into());
    }
    request.ready.take();
    if let Some(decision) = request.decision.take() {
        let _ = decision.send(allow);
    }
    Ok(())
}

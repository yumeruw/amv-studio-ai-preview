use serde::Serialize;
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{Mutex, mpsc},
};
use tauri::{Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

#[derive(Clone, Serialize)]
pub(crate) struct ConsentRequest {
    locale: &'static str,
    groups: BTreeMap<PathBuf, Vec<PathBuf>>,
}

struct PendingConsent {
    window: String,
    request: ConsentRequest,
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
    let app = parent.app_handle();
    let state = app.state::<DerushConsent>();
    // The requesting window cannot submit the decision for its own request.
    let label = format!("derush-consent-{}", uuid::Uuid::new_v4());
    let page = parent.url().map_err(|error| error.to_string())?;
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
                groups: group_sources(sources),
            },
            decision: Some(sender),
        });
    }
    let result = (|| {
        let dialog = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html".into()))
            .parent(parent)?
            .title(title)
            .inner_size(520.0, 360.0)
            .resizable(false)
            .skip_taskbar(true)
            .devtools(false)
            .visible(false)
            .center()
            .on_navigation(move |url| *url == page)
            .build()?;
        let closing = dialog.clone();
        dialog.on_window_event(move |event| {
            if matches!(
                event,
                WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
            ) {
                let _ = resolve_derush_consent(closing.clone(), false);
            }
        });
        let accepted = (|| {
            parent.set_enabled(false)?;
            dialog.show()?;
            dialog.set_focus()?;
            Ok(receiver.recv().unwrap_or(false))
        })();
        let _ = dialog.destroy();
        let _ = parent.set_enabled(true);
        let _ = parent.set_focus();
        accepted
    })();
    state.0.lock().map_err(|error| error.to_string())?.take();
    result.map_err(|error: tauri::Error| error.to_string())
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
pub(crate) fn resolve_derush_consent(window: WebviewWindow, allow: bool) -> Result<(), String> {
    let state = window.state::<DerushConsent>();
    let mut pending = state.0.lock().map_err(|error| error.to_string())?;
    let request = pending
        .as_mut()
        .filter(|request| request.window == window.label())
        .ok_or("mediaPreviewDenied")?;
    if let Some(decision) = request.decision.take() {
        let _ = decision.send(allow);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn groups_requested_files_by_full_folder_path() {
        let media = PathBuf::from("media");
        let first = media.join("first").join("Berserk");
        let second = media.join("second").join("Berserk");
        let sources = [
            first.join("Episode 01.mp4"),
            first.join("Episode 12.mp4"),
            second.join("Episode 01.mp4"),
        ];
        let groups = group_sources(&sources);
        assert_eq!(
            groups,
            BTreeMap::from([
                (
                    first,
                    vec!["Episode 01.mp4".into(), "Episode 12.mp4".into()]
                ),
                (second, vec!["Episode 01.mp4".into()]),
            ])
        );
    }
}

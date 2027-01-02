use tauri::{Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

pub(crate) fn close_all(app: &tauri::AppHandle) {
    for (name, view) in app.webview_windows() {
        if name.starts_with("program-") {
            let _ = view.destroy();
        }
    }
}

fn label(window: &WebviewWindow, id: &str) -> Result<String, String> {
    if window.label() != "main" {
        return Err("displayDenied".into());
    }
    let id = uuid::Uuid::parse_str(id).map_err(|_| "invalidDisplay")?;
    Ok(format!("program-{id}"))
}

#[tauri::command]
pub(crate) async fn close_program_display(window: WebviewWindow, id: String) -> Result<(), String> {
    let name = label(&window, &id)?;
    if let Some(view) = window.get_webview_window(&name) {
        view.destroy().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn open_program_display(window: WebviewWindow, id: String) -> Result<(), String> {
    let name = label(&window, &id)?;
    let current = window
        .current_monitor()
        .map_err(|e| e.to_string())?
        .ok_or("noOtherMonitor")?;
    let target = window
        .available_monitors()
        .map_err(|e| e.to_string())?
        .into_iter()
        .find(|monitor| monitor.position() != current.position())
        .ok_or("noOtherMonitor")?;
    let app = window.app_handle();
    close_all(app);
    let output = WebviewWindowBuilder::new(app, &name, WebviewUrl::App("index.html".into()))
        .title("AMV Studio AI · Montage")
        .visible(false)
        .decorations(false)
        .focused(false)
        .resizable(false)
        .disable_drag_drop_handler()
        .build()
        .map_err(|e| e.to_string())?;
    // Physical coordinates include negative origins and per-monitor DPI.
    if let Err(error) = output
        .set_position(*target.position())
        .and_then(|_| output.set_size(*target.size()))
        .and_then(|_| output.set_fullscreen(true))
        .and_then(|_| output.show())
    {
        let _ = output.destroy();
        return Err(error.to_string());
    }
    let _ = window.set_focus();
    Ok(())
}

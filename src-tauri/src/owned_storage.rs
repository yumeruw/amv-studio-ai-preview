use std::{fs, path::Path};

use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

pub(crate) fn file_size(path: &Path) -> Option<u64> {
    let metadata = fs::symlink_metadata(path).ok()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return None;
        }
    }
    metadata.is_file().then_some(metadata.len())
}

pub(crate) fn directory_is_owned(path: &Path) -> bool {
    let Some(parent) = path.parent().and_then(|path| fs::canonicalize(path).ok()) else {
        return false;
    };
    let Some(name) = path.file_name() else {
        return false;
    };
    fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_dir())
        && fs::canonicalize(path).is_ok_and(|resolved| resolved == parent.join(name))
}

pub(crate) fn confirm_trash(
    app: &tauri::AppHandle,
    description: &str,
    bytes: u64,
    french: bool,
) -> bool {
    let (value, units) = match bytes {
        0..1024 => (bytes.to_string(), if french { "o" } else { "B" }),
        1024..1_048_576 => (
            format!("{:.1}", bytes as f64 / 1024.0),
            if french { "Kio" } else { "KiB" },
        ),
        _ => (
            format!("{:.1}", bytes as f64 / 1_048_576.0),
            if french { "Mio" } else { "MiB" },
        ),
    };
    let (message, accept, cancel) = if french {
        (
            format!(
                "{description}\n\nEspace récupérable après vidage de la corbeille : {} {units}.",
                value.replace('.', ",")
            ),
            "Mettre à la corbeille",
            "Annuler",
        )
    } else {
        (
            format!("{description}\n\nSpace recovered after emptying the trash: {value} {units}."),
            "Move to trash",
            "Cancel",
        )
    };
    app.dialog()
        .message(message)
        .buttons(MessageDialogButtons::OkCancelCustom(
            accept.into(),
            cancel.into(),
        ))
        .blocking_show()
}

pub(crate) fn trash(path: &Path) -> Result<(), String> {
    if file_size(path).is_none() {
        return Err("storageFileUnavailable".into());
    }
    trash_regular_file(path)
}

#[cfg(windows)]
fn trash_regular_file(path: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
        CoUninitialize, IBindCtx,
    };
    use windows::Win32::UI::Shell::{
        FOF_ALLOWUNDO, FOF_NO_CONNECTED_ELEMENTS, FOF_NOERRORUI, FOF_NORECURSION, FOF_SILENT,
        FOFX_EARLYFAILURE, FOFX_RECYCLEONDELETE, FileOperation, IFileOperation,
        IFileOperationProgressSink, IShellItem, SHCreateItemFromParsingName,
    };
    use windows::core::PCWSTR;

    struct Com;
    impl Drop for Com {
        fn drop(&mut self) {
            unsafe { CoUninitialize() }
        }
    }
    let operation = || -> windows::core::Result<bool> {
        unsafe {
            CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
            let _com = Com;
            let mut wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
            if wide.starts_with(&[92, 92, 63, 92]) {
                wide.drain(..4);
            }
            let item: IShellItem =
                SHCreateItemFromParsingName(PCWSTR(wide.as_ptr()), None::<&IBindCtx>)?;
            let operation: IFileOperation =
                CoCreateInstance(&FileOperation, None, CLSCTX_INPROC_SERVER)?;
            operation.SetOperationFlags(
                FOF_ALLOWUNDO
                    | FOFX_RECYCLEONDELETE
                    | FOF_NO_CONNECTED_ELEMENTS
                    | FOF_NORECURSION
                    | FOF_SILENT
                    | FOF_NOERRORUI
                    | FOFX_EARLYFAILURE,
            )?;
            operation.DeleteItem(&item, None::<&IFileOperationProgressSink>)?;
            operation.PerformOperations()?;
            Ok(!operation.GetAnyOperationsAborted()?.as_bool())
        }
    };
    if operation().unwrap_or(false) && !path.exists() {
        Ok(())
    } else {
        Err("storageTrashUnavailable".into())
    }
}

#[cfg(target_os = "linux")]
fn trash_regular_file(path: &Path) -> Result<(), String> {
    crate::external_process::background_command("gio")
        .args(["trash", "--"])
        .arg(path)
        .output()
        .ok()
        .filter(|result| result.status.success() && !path.exists())
        .map(|_| ())
        .ok_or_else(|| "storageTrashUnavailable".into())
}

#[cfg(not(any(windows, target_os = "linux")))]
fn trash_regular_file(_path: &Path) -> Result<(), String> {
    Err("storageTrashUnavailable".into())
}

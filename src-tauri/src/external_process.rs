use std::{
    ffi::OsStr,
    path::{Path, PathBuf},
    process::Command,
    sync::RwLock,
};

static MEDIA_PAIR: RwLock<Option<PathBuf>> = RwLock::new(None);
#[cfg(windows)]
static MANAGED_ROOT: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

#[cfg(windows)]
pub(crate) fn set_managed_media_root(root: PathBuf) {
    let _ = MANAGED_ROOT.set(root.join("media-tools"));
}

pub(crate) fn select_media_pair(directory: Option<PathBuf>) {
    if let Ok(mut selected) = MEDIA_PAIR.write() {
        *selected = directory;
    }
}

pub(crate) fn media_candidates() -> Vec<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let mut dirs: Vec<_> = std::env::split_paths(&path)
        .filter(|path| path.is_absolute())
        .collect();
    #[cfg(windows)]
    dirs.extend(MANAGED_ROOT.get().cloned());
    #[cfg(not(windows))]
    dirs.push(PathBuf::from("/usr/bin"));
    let mut seen = std::collections::HashSet::new();
    dirs.retain(|dir| {
        seen.insert(dir.clone())
            && ["ffmpeg", "ffprobe"].iter().all(|program| {
                #[cfg(windows)]
                return find_windows_executable(program, [dir.clone()]).is_some();
                #[cfg(not(windows))]
                return dir.join(program).is_file();
            })
    });
    dirs
}

pub(crate) fn background_command(program: impl AsRef<OsStr>) -> Command {
    let command = Command::new(program);
    #[cfg(windows)]
    let command = {
        use std::os::windows::process::CommandExt;
        use windows::Win32::System::Threading::CREATE_NO_WINDOW;

        let mut command = command;
        command.creation_flags(CREATE_NO_WINDOW.0);
        command
    };
    command
}

pub(crate) fn media_command(program: &str) -> Result<Command, String> {
    media_program(program).map(background_command)
}

pub(crate) fn python_program(python: impl AsRef<Path>) -> PathBuf {
    let python = python.as_ref();
    // The Windows venv console redirector starts another console process.
    // pythonw follows the same pyvenv.cfg and keeps redirected standard streams.
    #[cfg(windows)]
    return python.with_file_name("pythonw.exe");
    #[cfg(not(windows))]
    python.to_path_buf()
}

pub(crate) fn python_command(python: impl AsRef<Path>) -> Command {
    background_command(python_program(python))
}

#[cfg(test)]
pub(crate) fn media_tool_available(program: &str) -> bool {
    media_command(program).is_ok_and(|mut command| {
        command
            .arg("-version")
            .output()
            .is_ok_and(|output| output.status.success())
    })
}

pub(crate) fn media_program(program: &str) -> Result<PathBuf, String> {
    if let Some(directory) = MEDIA_PAIR.read().ok().and_then(|pair| pair.clone()) {
        let file = directory.join(format!("{program}{}", std::env::consts::EXE_SUFFIX));
        if file.is_file() {
            return Ok(file);
        }
    }
    #[cfg(windows)]
    {
        let path = std::env::var_os("PATH").unwrap_or_default();
        let dirs = std::env::split_paths(&path).chain(MANAGED_ROOT.get().cloned());
        find_windows_executable(program, dirs).ok_or_else(|| "mediaToolsUnavailable".into())
    }
    #[cfg(not(windows))]
    {
        Ok(PathBuf::from(program))
    }
}

#[cfg(windows)]
fn find_windows_executable(
    program: &str,
    paths: impl IntoIterator<Item = PathBuf>,
) -> Option<PathBuf> {
    use std::{fs::File, io::Read};

    let filename = format!("{program}.exe");
    paths
        .into_iter()
        .filter(|directory| directory.is_absolute())
        .map(|directory| directory.join(&filename))
        .find(|candidate| {
            // Opening the file for reading doesn't activate a Windows App Execution
            // Alias. A real WinGet symlink can still be opened through its target.
            let mut signature = [0; 2];
            File::open(candidate)
                .and_then(|mut file| file.read_exact(&mut signature))
                .is_ok()
                && signature == *b"MZ"
        })
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn windows_path_skips_empty_aliases_and_uses_the_next_native_executable() {
        let parent = crate::semantic_model::Scratch::new(&std::env::temp_dir()).unwrap();
        let aliases = parent.0.join("WindowsApps");
        let bin = parent.0.join("FFmpeg réel");
        fs::create_dir(&aliases).unwrap();
        fs::create_dir(&bin).unwrap();
        fs::write(aliases.join("ffmpeg.exe"), []).unwrap();
        fs::write(aliases.join("ffprobe.cmd"), b"exit /b 0").unwrap();
        let executable = bin.join("ffmpeg.exe");
        fs::copy(std::env::current_exe().unwrap(), &executable).unwrap();

        assert_eq!(
            find_windows_executable("ffmpeg", [aliases.clone(), bin.clone()]),
            Some(executable)
        );
        assert_eq!(find_windows_executable("ffmpeg", [aliases.clone()]), None);
        assert_eq!(find_windows_executable("ffprobe", [aliases, bin]), None);
    }
}

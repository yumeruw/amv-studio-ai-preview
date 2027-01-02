//! Serve approved files through opaque, revocable URLs. Loopback HTTP also
//! supports GStreamer, which cannot open Tauri asset URLs on WebKitGTK.
use http_range::HttpRange;
use std::{
    collections::HashMap,
    fs::{File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    net::{Ipv4Addr, SocketAddrV4, TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};
use tauri::utils::config::Csp;
use uuid::Uuid;

const WORKERS: usize = 12;
const MAX_SOURCES: usize = 4096;
const MAX_HEADER: usize = 8192;
const TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Clone)]
struct Source {
    path: PathBuf,
    identity: (u64, u64),
    session: Option<String>,
    revoked: Arc<AtomicBool>,
    mime: &'static str,
    used: Instant,
}

pub(crate) struct MediaServer {
    address: SocketAddrV4,
    prefix: String,
    sources: Mutex<HashMap<Uuid, Source>>,
}

impl MediaServer {
    pub(crate) fn bind() -> io::Result<(Arc<Self>, TcpListener)> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let address = SocketAddrV4::new(Ipv4Addr::LOCALHOST, listener.local_addr()?.port());
        Ok((
            Arc::new(Self {
                address,
                prefix: format!("/media/{}/", Uuid::new_v4()),
                sources: Mutex::default(),
            }),
            listener,
        ))
    }

    pub(crate) fn allow_in_csp(&self, policy: &mut Option<Csp>) {
        if let Some(policy) = policy {
            let mut directives = HashMap::from(policy.clone());
            for name in ["img-src", "media-src"] {
                if let Some(sources) = directives.get_mut(name) {
                    sources.push(format!("http://{}{}", self.address, self.prefix));
                }
            }
            *policy = Csp::from(directives);
        }
    }

    pub(crate) fn serve(self: &Arc<Self>, listener: TcpListener) {
        let (send, receive) = mpsc::sync_channel(WORKERS);
        let receive = Arc::new(Mutex::new(receive));
        for _ in 0..WORKERS {
            let server = Arc::clone(self);
            let receive = Arc::clone(&receive);
            std::thread::spawn(move || {
                loop {
                    let stream = receive.lock().ok().and_then(|queue| queue.recv().ok());
                    let Some(stream) = stream else {
                        break;
                    };
                    let _ = server.reply(stream);
                }
            });
        }
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                // Drop overload instead of accepting an unbounded queue.
                let _ = send.try_send(stream);
            }
        });
    }

    pub(crate) fn register(&self, path: &Path, session: Option<&str>) -> Result<String, String> {
        let mime = match path
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str()
        {
            "mp4" | "m4v" => "video/mp4",
            "mkv" => "video/x-matroska",
            "webm" => "video/webm",
            "mov" => "video/quicktime",
            "avi" => "video/x-msvideo",
            "mp3" => "audio/mpeg",
            "wav" => "audio/wav",
            "flac" => "audio/flac",
            "aac" => "audio/aac",
            "m4a" => "audio/mp4",
            "ogg" => "audio/ogg",
            "bmp" => "image/bmp",
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "webp" => "image/webp",
            "gif" => "image/gif",
            _ => return Err("mediaPreviewDenied".into()),
        };
        let (_, identity) = open_source(path).ok_or("mediaPreviewDenied")?;
        let mut sources = self.sources.lock().map_err(|error| error.to_string())?;
        let source = Source {
            path: path.into(),
            identity,
            session: session.map(str::to_owned),
            revoked: Arc::new(AtomicBool::new(false)),
            mime,
            used: Instant::now(),
        };
        let existing = sources
            .iter()
            .find(|(_, entry)| entry.path == path && entry.session == source.session)
            .map(|(id, _)| *id);
        if let Some(id) = existing {
            let entry = sources.get_mut(&id).ok_or("mediaPreviewDenied")?;
            if entry.identity == identity {
                entry.used = Instant::now();
                return Ok(self.url(id));
            }
            entry.revoked.store(true, Ordering::Release);
            sources.remove(&id);
        }
        if sources.len() >= MAX_SOURCES
            && let Some(id) = sources
                .iter()
                .min_by_key(|(_, entry)| entry.used)
                .map(|(id, _)| *id)
            && let Some(source) = sources.remove(&id)
        {
            source.revoked.store(true, Ordering::Release);
        }
        let id = Uuid::new_v4();
        sources.insert(id, source);
        Ok(self.url(id))
    }

    fn url(&self, id: Uuid) -> String {
        format!("http://{}{}{id}", self.address, self.prefix)
    }

    pub(crate) fn authorized_url(&self, path: &Path, session: &str) -> Option<String> {
        let mut sources = self.sources.lock().ok()?;
        let (id, source) = sources.iter_mut().find(|(_, source)| {
            source.session.as_deref() == Some(session) && source.path == path
        })?;
        source.used = Instant::now();
        Some(self.url(*id))
    }

    pub(crate) fn is_currently_authorized(&self, path: &Path, session: &str) -> bool {
        let registration = self.sources.lock().ok().and_then(|mut sources| {
            let source = sources
                .values_mut()
                .find(|source| source.session.as_deref() == Some(session) && source.path == path)?;
            source.used = Instant::now();
            Some((source.identity, Arc::clone(&source.revoked)))
        });
        registration.is_some_and(|(identity, revoked)| {
            file_identity(path) == Some(identity) && !revoked.load(Ordering::Acquire)
        })
    }

    pub(crate) fn revoke(&self, session: &str) {
        if let Ok(mut sources) = self.sources.lock() {
            sources.retain(|_, source| {
                if source.session.as_deref() != Some(session) {
                    return true;
                }
                source.revoked.store(true, Ordering::Release);
                false
            });
        }
    }

    fn resolve(&self, url: &str) -> Option<(File, Source, u64)> {
        let id = Uuid::parse_str(url.strip_prefix(&self.prefix)?).ok()?;
        let source = {
            let mut sources = self.sources.lock().ok()?;
            let source = sources.get_mut(&id)?;
            source.used = Instant::now();
            source.clone()
        };
        let (file, identity) = open_source(&source.path)?;
        if identity != source.identity || source.revoked.load(Ordering::Acquire) {
            return None;
        }
        let length = file.metadata().ok()?.len();
        Some((file, source, length))
    }

    fn reply(&self, mut stream: TcpStream) -> io::Result<()> {
        stream.set_read_timeout(Some(TIMEOUT))?;
        stream.set_write_timeout(Some(TIMEOUT))?;
        let mut bytes = [0; MAX_HEADER];
        let mut received = 0;
        let started = Instant::now();
        let (method, path, host, range) = loop {
            if started.elapsed() > TIMEOUT {
                return empty(&mut stream, "408 Request Timeout");
            }
            if received == bytes.len() {
                return empty(&mut stream, "431 Request Header Fields Too Large");
            }
            let length = stream.read(&mut bytes[received..])?;
            if length == 0 {
                return Ok(());
            }
            received += length;
            let mut headers = [httparse::EMPTY_HEADER; 32];
            let mut request = httparse::Request::new(&mut headers);
            match request.parse(&bytes[..received]) {
                Ok(httparse::Status::Partial) => continue,
                Err(_) => return empty(&mut stream, "400 Bad Request"),
                Ok(httparse::Status::Complete(_)) => {}
            }
            let header = |name: &str| {
                request
                    .headers
                    .iter()
                    .find(|field| field.name.eq_ignore_ascii_case(name))
                    .and_then(|field| std::str::from_utf8(field.value).ok())
            };
            break (
                request.method.unwrap_or_default(),
                request.path.unwrap_or_default(),
                header("host"),
                header("range"),
            );
        };
        if !matches!(method, "GET" | "HEAD") {
            return empty(&mut stream, "405 Method Not Allowed");
        }
        if host != Some(self.address.to_string().as_str()) {
            return empty(&mut stream, "403 Forbidden");
        }
        let Some((mut file, source, length)) = self.resolve(path) else {
            return empty(&mut stream, "404 Not Found");
        };
        let full = HttpRange { start: 0, length };
        let (status, range, range_header) = if let Some(header) = range {
            match HttpRange::parse(header, length).ok().as_deref() {
                Some([range]) if range.length != 0 => (
                    "206 Partial Content",
                    *range,
                    format!(
                        "Content-Range: bytes {}-{}/{length}\r\n",
                        range.start,
                        range.start + range.length - 1
                    ),
                ),
                _ => {
                    write!(
                        stream,
                        "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{length}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
                    )?;
                    return Ok(());
                }
            }
        } else {
            ("200 OK", full, String::new())
        };
        write!(
            stream,
            "HTTP/1.1 {status}\r\nConnection: close\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nAccept-Ranges: bytes\r\nContent-Type: {}\r\nContent-Length: {}\r\n{range_header}\r\n",
            source.mime, range.length
        )?;
        if method == "GET" {
            file.seek(SeekFrom::Start(range.start))?;
            let mut reader = file.take(range.length);
            let mut buffer = [0; 64 * 1024];
            while !source.revoked.load(Ordering::Acquire) {
                let count = reader.read(&mut buffer)?;
                if count == 0 || source.revoked.load(Ordering::Acquire) {
                    break;
                }
                stream.write_all(&buffer[..count])?;
            }
        }
        Ok(())
    }
}

#[cfg(target_os = "linux")]
fn open_without_symlinks(path: &Path) -> io::Result<File> {
    use std::{
        ffi::CString,
        os::{fd::FromRawFd, unix::ffi::OsStrExt},
    };

    let name = CString::new(path.as_os_str().as_bytes())?;
    let flags = libc::O_RDONLY | libc::O_NONBLOCK | libc::O_CLOEXEC;
    let mut how: libc::open_how = unsafe { std::mem::zeroed() };
    how.flags = flags as u64;
    how.resolve = libc::RESOLVE_NO_SYMLINKS;
    // The syscall receives a NUL-terminated path and the size of its options.
    let fd = unsafe {
        libc::syscall(
            libc::SYS_openat2,
            libc::AT_FDCWD,
            name.as_ptr(),
            &how,
            std::mem::size_of_val(&how),
        )
    };
    if fd >= 0 {
        return Ok(unsafe { File::from_raw_fd(fd as i32) });
    }
    let error = io::Error::last_os_error();
    if matches!(error.raw_os_error(), Some(libc::ENOSYS | libc::EPERM)) {
        return open_components_without_symlinks(path, flags);
    }
    Err(error)
}

#[cfg(target_os = "linux")]
fn open_components_without_symlinks(path: &Path, flags: i32) -> io::Result<File> {
    use std::{
        ffi::CString,
        os::{
            fd::{AsRawFd, FromRawFd},
            unix::{ffi::OsStrExt, fs::OpenOptionsExt},
        },
        path::Component,
    };

    let mut components = path.components().peekable();
    if components.next() != Some(Component::RootDir) {
        return Err(io::Error::from(io::ErrorKind::InvalidInput));
    }
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_PATH | libc::O_DIRECTORY)
        .open("/")?;
    while let Some(component) = components.next() {
        let Component::Normal(name) = component else {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        };
        let name = CString::new(name.as_bytes())?;
        let open_flags = if components.peek().is_some() {
            libc::O_PATH | libc::O_DIRECTORY | libc::O_CLOEXEC
        } else {
            flags
        };
        // The parent descriptor stays open through the lookup of this component.
        let fd = unsafe {
            libc::openat(
                file.as_raw_fd(),
                name.as_ptr(),
                open_flags | libc::O_NOFOLLOW,
            )
        };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        file = unsafe { File::from_raw_fd(fd) };
    }
    Ok(file)
}

#[cfg(target_os = "linux")]
fn open_source(path: &Path) -> Option<(File, (u64, u64))> {
    use std::{
        fs,
        os::{fd::AsRawFd, unix::fs::MetadataExt},
    };

    let file = open_without_symlinks(path).ok()?;
    let metadata = file.metadata().ok()?;
    // Validate the opened handle itself, including races on ancestor directories.
    let opened = fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd())).ok()?;
    (metadata.is_file() && opened == path).then_some((file, (metadata.dev(), metadata.ino())))
}

pub(crate) fn file_identity(path: &Path) -> Option<(u64, u64)> {
    #[cfg(any(windows, target_os = "linux"))]
    {
        open_source(path).map(|(_, identity)| identity)
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = path;
        None
    }
}

#[cfg(windows)]
fn open_source(path: &Path) -> Option<(File, (u64, u64))> {
    use std::{
        ffi::OsString,
        os::windows::{ffi::OsStringExt, fs::OpenOptionsExt, io::AsRawHandle},
    };
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, FILE_FLAG_OPEN_REPARSE_POINT, FILE_NAME_NORMALIZED,
            GetFileInformationByHandle, GetFinalPathNameByHandleW,
        },
    };

    // Run the Windows local-path policy before opening anything. Inspect the
    // final name and identity on the same handle that will provide the bytes.
    if crate::windows_local_media_path(path, 32).ok()? != path {
        return None;
    }
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
        .open(path)
        .ok()?;
    let handle = HANDLE(file.as_raw_handle());
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    unsafe { GetFileInformationByHandle(handle, &mut info) }.ok()?;
    let mut name = vec![0; path.as_os_str().len() + 1];
    let len =
        unsafe { GetFinalPathNameByHandleW(handle, &mut name, FILE_NAME_NORMALIZED) } as usize;
    if len == 0 || len >= name.len() || Path::new(&OsString::from_wide(&name[..len])) != path
        || info.dwFileAttributes & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT
        || !file.metadata().ok()?.is_file()
    {
        return None;
    }
    let index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    Some((file, (u64::from(info.dwVolumeSerialNumber), index)))
}

fn empty(stream: &mut TcpStream, status: &str) -> io::Result<()> {
    write!(
        stream,
        "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
    )
}

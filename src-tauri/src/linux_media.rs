//! WebKitGTK routes media requests through GStreamer, which cannot open Tauri's
//! custom asset URI on our supported runtime. Keep Tauri's file scope in force
//! and translate approved files into opaque, process-local HTTP URLs.
use http_range::HttpRange;
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    net::{Ipv4Addr, SocketAddrV4, TcpListener, TcpStream},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, mpsc},
    time::{Duration, Instant},
};
use tauri::{Manager, scope::fs::Scope, utils::config::Csp};
use uuid::Uuid;

const WORKERS: usize = 12;
const MAX_SOURCES: usize = 4096;
const MAX_HEADER: usize = 8192;
const TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Clone)]
struct Source {
    path: PathBuf,
    device: u64,
    inode: u64,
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
            if let Some(media) = directives.get_mut("media-src") {
                media.push(format!("http://{}{}", self.address, self.prefix));
                *policy = Csp::from(directives);
            }
        }
    }

    pub(crate) fn serve(self: &Arc<Self>, listener: TcpListener, scope: Scope) {
        let (send, receive) = mpsc::sync_channel(WORKERS);
        let receive = Arc::new(Mutex::new(receive));
        for _ in 0..WORKERS {
            let server = Arc::clone(self);
            let scope = scope.clone();
            let receive = Arc::clone(&receive);
            std::thread::spawn(move || {
                loop {
                    let stream = receive.lock().ok().and_then(|queue| queue.recv().ok());
                    let Some(stream) = stream else {
                        break;
                    };
                    let _ = server.reply(stream, &|path| scope.is_allowed(path));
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

    fn register(&self, path: &Path) -> Result<String, String> {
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
            _ => return Err("mediaPreviewDenied".into()),
        };
        let metadata = fs::symlink_metadata(path).map_err(|error| error.to_string())?;
        if !metadata.is_file() || !path.is_absolute() {
            return Err("mediaPreviewDenied".into());
        }
        let mut sources = self.sources.lock().map_err(|error| error.to_string())?;
        let source = Source {
            path: path.into(),
            device: metadata.dev(),
            inode: metadata.ino(),
            mime,
            used: Instant::now(),
        };
        let existing = sources
            .iter()
            .find(|(_, entry)| {
                entry.path == path && entry.device == source.device && entry.inode == source.inode
            })
            .map(|(id, _)| *id);
        if existing.is_none() && sources.len() >= MAX_SOURCES {
            if let Some(id) = sources
                .iter()
                .min_by_key(|(_, entry)| entry.used)
                .map(|(id, _)| *id)
            {
                sources.remove(&id);
            }
        }
        let id = existing.unwrap_or_else(Uuid::new_v4);
        sources.insert(id, source);
        Ok(format!("http://{}{}{id}", self.address, self.prefix))
    }

    fn resolve(
        &self,
        url: &str,
        is_allowed: &impl Fn(&Path) -> bool,
    ) -> Option<(File, Source, u64)> {
        let id = Uuid::parse_str(url.strip_prefix(&self.prefix)?).ok()?;
        let source = {
            let mut sources = self.sources.lock().ok()?;
            let source = sources.get_mut(&id)?;
            source.used = Instant::now();
            source.clone()
        };
        let file = open_scoped_source(&source, is_allowed)?;
        let length = file.metadata().ok()?.len();
        Some((file, source, length))
    }

    fn reply(&self, mut stream: TcpStream, is_allowed: &impl Fn(&Path) -> bool) -> io::Result<()> {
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
        let Some((mut file, source, length)) = self.resolve(path, is_allowed) else {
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
            io::copy(&mut file.take(range.length), &mut stream)?;
        }
        Ok(())
    }
}

fn open_scoped_source(source: &Source, is_allowed: &impl Fn(&Path) -> bool) -> Option<File> {
    if source.path.canonicalize().ok().as_deref() != Some(source.path.as_path())
        || !is_allowed(&source.path)
    {
        return None;
    }
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(&source.path)
        .ok()?;
    let metadata = file.metadata().ok()?;
    (metadata.is_file() && metadata.dev() == source.device && metadata.ino() == source.inode)
        .then_some(file)
}

fn empty(stream: &mut TcpStream, status: &str) -> io::Result<()> {
    write!(
        stream,
        "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
    )
}

pub(crate) fn playable_media_url(
    app: tauri::AppHandle,
    path: String,
) -> Result<Option<String>, String> {
    let path = PathBuf::from(path);
    if path.canonicalize().ok().as_deref() != Some(path.as_path())
        || !app.asset_protocol_scope().is_allowed(&path)
    {
        return Err("mediaPreviewDenied".into());
    }
    app.try_state::<Arc<MediaServer>>()
        .ok_or("mediaStreamUnavailable")?
        .register(&path)
        .map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(
        server: &MediaServer,
        listener: &TcpListener,
        message: &str,
        allowed: bool,
    ) -> String {
        std::thread::scope(|scope| {
            scope.spawn(|| {
                server
                    .reply(listener.accept().unwrap().0, &|_| allowed)
                    .unwrap()
            });
            let mut socket = TcpStream::connect(server.address).unwrap();
            socket.set_read_timeout(Some(TIMEOUT)).unwrap();
            socket.write_all(message.as_bytes()).unwrap();
            let mut result = String::new();
            socket.read_to_string(&mut result).unwrap();
            result
        })
    }

    #[test]
    fn streams_byte_ranges_and_rejects_revoked_or_replaced_files() {
        let scratch = crate::semantic_model::Scratch::new(&std::env::temp_dir()).unwrap();
        let path = scratch.0.canonicalize().unwrap().join("clip.mp4");
        fs::write(&path, "0123456789").unwrap();
        let (server, listener) = MediaServer::bind().unwrap();
        let url = server.register(&path).unwrap();
        let address = server.address;
        let route = url.strip_prefix(&format!("http://{address}")).unwrap();
        let range = format!("GET {route} HTTP/1.1\r\nHost: {address}\r\nRange: bytes=3-5\r\n\r\n");
        let part = request(&server, &listener, &range, true);
        assert!(part.starts_with("HTTP/1.1 206"));
        assert!(part.contains("Content-Range: bytes 3-5/10"));
        assert!(part.ends_with("\r\n\r\n345"));
        let head = format!("HEAD {route} HTTP/1.1\r\nHost: {address}\r\n\r\n");
        assert!(request(&server, &listener, &head, true).ends_with("Content-Length: 10\r\n\r\n"));
        let invalid = range.replace("3-5", "50-");
        assert!(request(&server, &listener, &invalid, true).starts_with("HTTP/1.1 416"));
        let other_host = range.replace(&format!("Host: {address}"), "Host: example.invalid");
        assert!(request(&server, &listener, &other_host, true).starts_with("HTTP/1.1 403"));
        let unknown_token = range.replace(&server.prefix, "/media/invalid/");
        assert!(request(&server, &listener, &unknown_token, true).starts_with("HTTP/1.1 404"));
        assert!(request(&server, &listener, &range, false).starts_with("HTTP/1.1 404"));
        fs::write(scratch.0.join("replacement.mp4"), "unapproved").unwrap();
        fs::rename(scratch.0.join("replacement.mp4"), &path).unwrap();
        assert!(request(&server, &listener, &range, true).starts_with("HTTP/1.1 404"));
    }
}

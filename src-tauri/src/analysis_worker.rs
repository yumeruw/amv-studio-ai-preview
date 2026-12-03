use std::{
    ffi::OsString,
    fs,
    io::{self, BufRead, BufReader, Cursor, Read, Write},
    process::{ChildStdin, Command, Stdio},
    sync::{
        Mutex, TryLockError,
        mpsc::{Receiver, RecvTimeoutError, sync_channel},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use serde::Serialize;

use crate::{
    export_process::{ManagedChild, configure, drain_bounded},
    semantic_model::Scratch,
};

const IDLE: Duration = Duration::from_secs(45);
const POLL: Duration = Duration::from_millis(50);
const MAX_FRAME: usize = 64 * 1024;
pub(crate) const PROTOCOL: &str = include_str!("../../workers/analysis_protocol.py");

pub(crate) static CUTS: WorkerSlot = WorkerSlot::new("dérushage");
pub(crate) static SEMANTIC: WorkerSlot = WorkerSlot::new("SigLIP 2");
pub(crate) static TAGGER: WorkerSlot = WorkerSlot::new("WD Tagger");

fn profiling() -> bool {
    cfg!(debug_assertions) && std::env::var_os("AMV_ANALYSIS_PROFILE").is_some()
}

pub(crate) fn profile(stage: &str, started: Instant) {
    if profiling() {
        eprintln!(
            "analyse · {stage} · {:.1} ms",
            started.elapsed().as_secs_f64() * 1000.0
        );
    }
}

pub(crate) struct WorkerSlot {
    name: &'static str,
    worker: Mutex<Option<Worker>>,
}

impl WorkerSlot {
    const fn new(name: &'static str) -> Self {
        Self {
            name,
            worker: Mutex::new(None),
        }
    }

    pub(crate) fn retire(&self) {
        if let Ok(mut slot) = self.worker.try_lock() {
            drop(slot.take());
        }
    }

    pub(crate) fn request<T>(
        &'static self,
        key: Vec<OsString>,
        start: impl FnOnce() -> Result<(Command, Scratch), String>,
        request: &impl Serialize,
        timeout: Duration,
        check: &impl Fn() -> Result<(), String>,
        parse: impl FnOnce(&mut dyn Read) -> io::Result<T>,
    ) -> Result<T, String> {
        check()?;
        let mut slot = self.worker.lock().map_err(|e| e.to_string())?;
        check()?;
        if slot
            .as_ref()
            .is_some_and(|worker| worker.key != key || worker.used.elapsed() >= IDLE)
        {
            drop(slot.take());
        }
        if slot.is_none() {
            let started = Instant::now();
            let (command, scratch) = start()?;
            let worker = Worker::start(key, command, scratch)?;
            let id = worker.id;
            *slot = Some(worker);
            if let Err(error) = thread::Builder::new().spawn(move || self.reap_idle(id)) {
                drop(slot.take());
                return Err(error.to_string());
            }
            profile(&format!("{} · démarrage du processus", self.name), started);
        }
        let worker = slot.as_mut().expect("worker started");
        let started = Instant::now();
        let output = worker.request(request, timeout, check, parse);
        let _ = fs::remove_file(worker.scratch.0.join("worker-request.json"));
        worker.used = Instant::now();
        match output {
            Ok(value) => {
                profile(self.name, started);
                Ok(value)
            }
            Err(error) => {
                let worker = slot.take().expect("worker failed");
                let details = worker.stop();
                check()?;
                Err(if details.is_empty() {
                    format!("{} : {error}", self.name)
                } else {
                    format!("{} : {error}\n{details}", self.name)
                })
            }
        }
    }

    fn reap_idle(&self, id: uuid::Uuid) {
        loop {
            thread::sleep(Duration::from_secs(1));
            match self.worker.try_lock() {
                Ok(mut slot) => match slot.as_ref() {
                    Some(worker) if worker.id == id => {
                        if worker.used.elapsed() >= IDLE {
                            drop(slot.take());
                            return;
                        }
                    }
                    _ => return,
                },
                Err(TryLockError::WouldBlock) => continue,
                Err(TryLockError::Poisoned(_)) => return,
            }
        }
    }
}

type Frame = io::Result<Option<Vec<u8>>>;

struct Worker {
    key: Vec<OsString>,
    id: uuid::Uuid,
    used: Instant,
    child: Option<ManagedChild>,
    stdin: ChildStdin,
    frames: Receiver<Frame>,
    stderr: Option<JoinHandle<io::Result<(Vec<u8>, bool)>>>,
    scratch: Scratch,
}

impl Worker {
    fn start(key: Vec<OsString>, mut command: Command, scratch: Scratch) -> Result<Self, String> {
        configure(&mut command);
        if !profiling() {
            command.env_remove("AMV_ANALYSIS_PROFILE");
        }
        let mut child = ManagedChild::spawn(
            command
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped()),
        )
        .map_err(|e| format!("Impossible de démarrer le worker : {e}"))?;
        let stdin = child.child.stdin.take().expect("piped stdin");
        let mut stdout = child.child.stdout.take().expect("piped stdout");
        let stderr = child.child.stderr.take().expect("piped stderr");
        let (sender, frames) = sync_channel(4);
        thread::Builder::new()
            .spawn(move || {
                loop {
                    let result = read_frame(&mut stdout);
                    let failed = result.is_err();
                    if sender.send(result).is_err() || failed {
                        break;
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        let stderr = thread::Builder::new()
            .spawn(move || worker_diagnostics(stderr))
            .map_err(|e| e.to_string())?;
        Ok(Self {
            key,
            id: uuid::Uuid::new_v4(),
            used: Instant::now(),
            child: Some(child),
            stdin,
            frames,
            stderr: Some(stderr),
            scratch,
        })
    }

    fn request<T>(
        &mut self,
        request: &impl Serialize,
        timeout: Duration,
        check: &impl Fn() -> Result<(), String>,
        parse: impl FnOnce(&mut dyn Read) -> io::Result<T>,
    ) -> io::Result<T> {
        let path = self.scratch.0.join("worker-request.json");
        serde_json::to_writer(fs::File::create(path)?, request)?;
        // Only one byte is written per request, and there is never a pending request.
        self.stdin.write_all(b"R")?;
        let mut response = Response {
            frames: &self.frames,
            buffer: Cursor::new(Vec::new()),
            started: Instant::now(),
            timeout,
            check,
            completed: false,
        };
        let result = parse(&mut response)?;
        if response.read(&mut [0])? != 0 {
            return Err(io::Error::other(
                "Le worker a renvoyé des données inattendues.",
            ));
        }
        check().map_err(io::Error::other)?;
        Ok(result)
    }

    fn stop(mut self) -> String {
        drop(self.child.take());
        let bytes = self
            .stderr
            .take()
            .and_then(|thread| thread.join().ok())
            .and_then(Result::ok)
            .map(|(bytes, _)| bytes)
            .unwrap_or_default();
        String::from_utf8_lossy(&bytes)
            .trim()
            .chars()
            .take(900)
            .collect()
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        drop(self.child.take());
    }
}

fn worker_diagnostics(stderr: impl Read) -> io::Result<(Vec<u8>, bool)> {
    if !profiling() {
        return drain_bounded(stderr, 4096);
    }
    let mut reader = BufReader::new(stderr);
    let mut diagnostics = Vec::new();
    let mut line = Vec::new();
    let mut truncated = false;
    while reader.by_ref().take(4096).read_until(b'\n', &mut line)? > 0 {
        if let Some(report) = line.strip_prefix(b"AMV_PROFILE ") {
            eprintln!("analyse · {}", String::from_utf8_lossy(report).trim_end());
        } else {
            let keep = line.len().min(4096 - diagnostics.len());
            diagnostics.extend_from_slice(&line[..keep]);
            truncated |= keep < line.len();
        }
        line.clear();
    }
    Ok((diagnostics, truncated))
}

fn read_frame(reader: &mut impl Read) -> Frame {
    let mut length = [0; 4];
    reader.read_exact(&mut length).map_err(|error| {
        if error.kind() == io::ErrorKind::UnexpectedEof {
            io::Error::new(
                error.kind(),
                "Le worker s’est arrêté avant la fin de sa réponse.",
            )
        } else {
            error
        }
    })?;
    let size = u32::from_le_bytes(length) as usize;
    if size == 0 {
        return Ok(None);
    }
    if size > MAX_FRAME {
        return Err(io::Error::other("Réponse trop grande du worker."));
    }
    let mut bytes = vec![0; size];
    reader.read_exact(&mut bytes)?;
    Ok(Some(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_oversized_and_truncated_frames() {
        let oversized = (MAX_FRAME as u32 + 1).to_le_bytes();
        assert!(read_frame(&mut &oversized[..]).is_err());
        assert!(read_frame(&mut &[3, 0, 0, 0, 1][..]).is_err());
        assert!(read_frame(&mut &[0, 0, 0, 0][..]).unwrap().is_none());
    }

    #[test]
    fn response_delimiter_leaves_the_next_request_intact() {
        let (sender, frames) = sync_channel(4);
        sender.send(Ok(Some(b"one".to_vec()))).unwrap();
        sender.send(Ok(None)).unwrap();
        sender.send(Ok(Some(b"two".to_vec()))).unwrap();
        let mut response = Response {
            frames: &frames,
            buffer: Cursor::new(Vec::new()),
            started: Instant::now(),
            timeout: Duration::from_secs(1),
            check: &|| Ok(()),
            completed: false,
        };
        let mut first = String::new();
        response.read_to_string(&mut first).unwrap();
        assert_eq!(first, "one");
        assert_eq!(frames.recv().unwrap().unwrap().unwrap(), b"two");
    }

    #[test]
    fn waiting_for_a_response_honors_cancellation_and_deadline() {
        let (_sender, frames) = sync_channel(4);
        let mut response = Response {
            frames: &frames,
            buffer: Cursor::new(Vec::new()),
            started: Instant::now(),
            timeout: Duration::ZERO,
            check: &|| Err("cancelled".into()),
            completed: false,
        };
        assert_eq!(
            response.read(&mut [0]).unwrap_err().to_string(),
            "cancelled"
        );
        response.check = &|| Ok(());
        assert_eq!(
            response.read(&mut [0]).unwrap_err().kind(),
            io::ErrorKind::TimedOut
        );
    }

    #[test]
    #[ignore = "requires a Python executable in an isolated analysis profile"]
    fn persistent_process_restarts_after_cancellation_and_reuses_the_replacement() {
        static SLOT: WorkerSlot = WorkerSlot::new("test");
        let root = crate::test_paths::root().unwrap();
        assert!(root.join("profile-marker.json").is_file());
        let python = crate::ai_torch_runtime::python(&root.join("local-data/ai-torch-cu128"));
        let start = || {
            let scratch = Scratch::new(&root.join("cache"))?;
            fs::write(scratch.0.join("analysis_protocol.py"), PROTOCOL).unwrap();
            let script = r#"
import sys, time
sys.path.insert(0, ".")
from analysis_protocol import serve
def handle(request, output):
    if request == "block":
        time.sleep(30)
    output.write(request.encode("ascii"))
serve(handle)
"#;
            let mut command = crate::external_process::python_command(&python);
            command
                .current_dir(&scratch.0)
                .args(["-I", "-B", "-c", script]);
            Ok((command, scratch))
        };
        let key = || vec![python.as_os_str().to_owned()];
        let parse = |pipe: &mut dyn Read| {
            let mut value = String::new();
            pipe.read_to_string(&mut value)?;
            Ok(value)
        };
        let started = Instant::now();
        assert_eq!(
            SLOT.request(
                key(),
                start,
                &"block",
                Duration::from_secs(10),
                &|| {
                    if started.elapsed() >= Duration::from_millis(500) {
                        Err("annulé".into())
                    } else {
                        Ok(())
                    }
                },
                parse
            )
            .unwrap_err(),
            "annulé"
        );
        assert!(SLOT.worker.lock().unwrap().is_none());
        for (request, reuse) in [("first", false), ("second", true)] {
            let result = SLOT
                .request(
                    key(),
                    || {
                        assert!(!reuse, "le processus était déjà prêt");
                        start()
                    },
                    &request,
                    Duration::from_secs(5),
                    &|| Ok(()),
                    parse,
                )
                .unwrap();
            assert_eq!(result, request);
        }
        SLOT.retire();
        assert!(SLOT.worker.lock().unwrap().is_none());
    }
}

struct Response<'a> {
    frames: &'a Receiver<Frame>,
    buffer: Cursor<Vec<u8>>,
    started: Instant,
    timeout: Duration,
    check: &'a dyn Fn() -> Result<(), String>,
    completed: bool,
}

impl Read for Response<'_> {
    fn read(&mut self, target: &mut [u8]) -> io::Result<usize> {
        if target.is_empty() || self.completed {
            return Ok(0);
        }
        loop {
            let count = self.buffer.read(target)?;
            if count > 0 {
                return Ok(count);
            }
            (self.check)().map_err(io::Error::other)?;
            if self.started.elapsed() >= self.timeout {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "Le worker n’a pas répondu à temps.",
                ));
            }
            match self.frames.recv_timeout(POLL) {
                Ok(Ok(Some(bytes))) => self.buffer = Cursor::new(bytes),
                Ok(Ok(None)) => {
                    self.completed = true;
                    return Ok(0);
                }
                Ok(Err(error)) => return Err(error),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "Le worker s’est arrêté.",
                    ));
                }
            }
        }
    }
}

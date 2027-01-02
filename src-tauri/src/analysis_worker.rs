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

    fn prepare(
        &'static self,
        slot: &mut Option<Worker>,
        key: Vec<OsString>,
        start: impl FnOnce() -> Result<(Command, Scratch), String>,
    ) -> Result<(), String> {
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
        Ok(())
    }

    // Only the Python dependencies are imported before the first request.
    // The active model still has exclusive use of the GPU.
    pub(crate) fn preload(
        &'static self,
        key: Vec<OsString>,
        start: impl FnOnce() -> Result<(Command, Scratch), String>,
    ) -> Result<(), String> {
        let Ok(mut slot) = self.worker.try_lock() else {
            return Ok(());
        };
        if slot.as_ref().is_some_and(|worker| worker.used_model) {
            drop(slot.take());
        }
        self.prepare(&mut slot, key, start)?;
        if let Some(worker) = slot.as_mut() {
            worker.used = Instant::now();
        }
        Ok(())
    }

    pub(crate) fn retire_preload(&self) {
        if let Ok(mut slot) = self.worker.try_lock()
            && slot.as_ref().is_some_and(|worker| !worker.used_model)
        {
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
        // A speculative import can fail while another model is running. Retry
        // at the actual request, not once per clip during the preload pass.
        if slot.as_mut().is_some_and(|worker| !worker.is_running()) {
            drop(slot.take());
        }
        self.prepare(&mut slot, key, start)?;
        let worker = slot.as_mut().expect("worker started");
        worker.used_model = true;
        let started = Instant::now();
        let output = worker.request(request, timeout, check, parse);
        profile(self.name, started);
        let _ = fs::remove_file(worker.scratch.0.join("worker-request.json"));
        worker.used = Instant::now();
        match output {
            Ok(value) => Ok(value),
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
type StderrReader = JoinHandle<io::Result<(Vec<u8>, bool)>>;

struct Worker {
    key: Vec<OsString>,
    id: uuid::Uuid,
    used: Instant,
    used_model: bool,
    child: Option<ManagedChild>,
    stdin: ChildStdin,
    frames: Receiver<Frame>,
    stderr: Option<StderrReader>,
    scratch: Scratch,
}

impl Worker {
    fn is_running(&mut self) -> bool {
        self.child
            .as_mut()
            .is_some_and(|child| matches!(child.try_wait(), Ok(None)))
    }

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
            used_model: false,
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

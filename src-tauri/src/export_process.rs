use std::io::{self, Read};
use std::process::{Child, ChildStdin, ChildStdout, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

pub const PROBE_TIMEOUT: Duration = Duration::from_secs(30);
const LOCAL_MEDIA_FORMATS: &str = "mov,matroska,webm,avi,wav,mp3,flac,aac,ogg,mpegts,mpeg,flv,asf,aiff,png_pipe,jpeg_pipe,webp_pipe,bmp_pipe,gif,tiff_pipe";
pub(crate) const LOCAL_MEDIA_INPUT: &[&str] = &[
    "-protocol_whitelist",
    "file",
    "-format_whitelist",
    LOCAL_MEDIA_FORMATS,
];

pub(crate) fn allow_image_demuxer(command: &mut Command) {
    command
        .arg("-format_whitelist")
        .arg(format!("{LOCAL_MEDIA_FORMATS},image2"));
}

pub(crate) fn literal_image_input(command: &mut Command) {
    command.args(["-f", "image2", "-pattern_type", "none"]);
}

pub(crate) fn image_path_may_be_a_pattern(path: &std::path::Path) -> bool {
    path.components().any(|component| {
        matches!(component, std::path::Component::Normal(name) if name
            .as_encoded_bytes()
            .iter()
            .any(|byte| matches!(byte, b'%' | b'*' | b'?' | b'[' | b']' | b'{' | b'}')))
    })
}
const POLL_INTERVAL: Duration = Duration::from_millis(50);
const DIAGNOSTIC_LIMIT: usize = 16 * 1024;

// Keep the beginning of the output but continue consuming the entire pipe.
pub fn drain_bounded(mut reader: impl Read, limit: usize) -> io::Result<(Vec<u8>, bool)> {
    let mut bytes = Vec::new();
    let mut truncated = false;
    let mut buffer = [0; 8192];
    loop {
        let size = match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(size) => size,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        let kept = size.min(limit - bytes.len());
        bytes.extend_from_slice(&buffer[..kept]);
        truncated |= kept < size;
    }
    Ok((bytes, truncated))
}

pub fn run<T: Send>(
    command: &mut Command,
    name: &str,
    deadline: Option<Duration>,
    check: impl FnMut() -> Result<(), String>,
    read_stdout: impl FnOnce(ChildStdout) -> io::Result<T> + Send,
) -> Result<T, String> {
    run_with_optional_input(
        command,
        name,
        deadline,
        check,
        read_stdout,
        None::<fn(ChildStdin, &AtomicBool) -> Result<(), String>>,
    )
}

pub(crate) fn run_with_optional_input<T: Send>(
    command: &mut Command,
    name: &str,
    deadline: Option<Duration>,
    mut check: impl FnMut() -> Result<(), String>,
    read_stdout: impl FnOnce(ChildStdout) -> io::Result<T> + Send,
    write_stdin: Option<impl FnOnce(ChildStdin, &AtomicBool) -> Result<(), String> + Send>,
) -> Result<T, String> {
    check()?;
    configure(command);
    let mut child = ManagedChild::spawn(
        command
            .stdin(if write_stdin.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped()),
    )
    .map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            format!(
                "{name} est introuvable. Vérifiez l’installation de FFmpeg et la variable PATH."
            )
        } else {
            format!("Impossible de démarrer ou d’isoler {name} : {error}")
        }
    })?;
    let stdout = child.child.stdout.take().expect("piped stdout");
    let stderr = child.child.stderr.take().expect("piped stderr");
    let started = Instant::now();
    let stdin = child.child.stdin.take();
    let receiver_stopped = AtomicBool::new(false);
    let producer_failed = AtomicBool::new(false);
    let (status, stdout, stderr, input) = thread::scope(|scope| {
        let stdout_reader = scope.spawn(move || read_stdout(stdout));
        let waiter = thread::current();
        let stderr_waiter = waiter.clone();
        let stderr_reader = scope.spawn(move || {
            let result = drain_bounded(stderr, DIAGNOSTIC_LIMIT);
            stderr_waiter.unpark();
            result
        });
        let stopped = &receiver_stopped;
        let failed = &producer_failed;
        let stdin_writer = write_stdin.zip(stdin).map(|(write, stdin)| {
            scope.spawn(move || {
                let result = write(stdin, stopped);
                failed.store(result.is_err(), Ordering::Release);
                waiter.unpark();
                result
            })
        });

        let status: Result<ExitStatus, String> = loop {
            if let Err(error) = check() {
                break Err(error);
            }
            if producer_failed.load(Ordering::Acquire) {
                break Err(format!("L’entrée de {name} s’est interrompue."));
            }
            if deadline.is_some_and(|limit| started.elapsed() >= limit) {
                break Err(format!("{name} n’a pas répondu avant le délai prévu."));
            }
            match child.try_wait() {
                Ok(Some(status)) => break Ok(status),
                Ok(None) => thread::park_timeout(POLL_INTERVAL),
                Err(error) => break Err(format!("Impossible d’attendre {name} : {error}")),
            }
        };
        receiver_stopped.store(true, Ordering::Release);
        // Close the process group before joining. Descendants can inherit the pipes.
        drop(child);
        (
            status,
            stdout_reader.join(),
            stderr_reader.join(),
            stdin_writer.map(|writer| writer.join()),
        )
    });
    check()?;
    if let Some(result) = input {
        result.map_err(|_| format!("L’entrée de {name} s’est interrompue."))??;
    }
    let status = status?;
    if !status.success() {
        let (details, truncated) = stderr.ok().and_then(Result::ok).unwrap_or_default();
        let details = String::from_utf8_lossy(&details);
        let details = details.trim().chars().take(900).collect::<String>();
        if details.is_empty() {
            return Err(format!("{name} a échoué ({status})."));
        }
        let suffix = if truncated {
            " [diagnostic tronqué]"
        } else {
            ""
        };
        return Err(format!("{name} a échoué : {details}{suffix}"));
    }
    stdout
        .map_err(|_| format!("Le suivi de {name} s’est interrompu."))?
        .map_err(|error| format!("Impossible de lire la sortie de {name} : {error}"))
}

pub(crate) fn configure(command: &mut Command) {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
        // Only async-signal-safe operations between fork and exec.
        let parent = unsafe { libc::getpid() };
        unsafe {
            command.pre_exec(move || {
                if libc::prctl(
                    libc::PR_SET_PDEATHSIG,
                    libc::SIGKILL as libc::c_ulong,
                    0 as libc::c_ulong,
                    0 as libc::c_ulong,
                    0 as libc::c_ulong,
                ) == -1
                {
                    return Err(io::Error::last_os_error());
                }
                if libc::getppid() != parent {
                    return Err(io::Error::from_raw_os_error(libc::ESRCH));
                }
                Ok(())
            });
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = command;
}

pub(crate) struct ManagedChild {
    pub(crate) child: Child,
    reaped: bool,
    #[cfg(windows)]
    job: windows_job::Job,
}

impl ManagedChild {
    pub(crate) fn spawn(command: &mut Command) -> io::Result<Self> {
        #[cfg(windows)]
        let job = windows_job::Job::new()?;
        let child = command.spawn()?;
        let managed = Self {
            child,
            reaped: false,
            #[cfg(windows)]
            job,
        };
        #[cfg(windows)]
        managed.job.assign(&managed.child)?;
        Ok(managed)
    }

    pub(crate) fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        #[cfg(target_os = "linux")]
        {
            // Observe the exit without reaping the PID so it cannot be reused
            // before we signal the remaining members of this process group.
            let mut info = std::mem::MaybeUninit::<libc::siginfo_t>::zeroed();
            let result = unsafe {
                libc::waitid(
                    libc::P_PID,
                    self.child.id(),
                    info.as_mut_ptr(),
                    libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
                )
            };
            if result == -1 {
                let error = io::Error::last_os_error();
                return if error.kind() == io::ErrorKind::Interrupted {
                    Ok(None)
                } else {
                    Err(error)
                };
            }
            if unsafe { info.assume_init().si_pid() } == 0 {
                return Ok(None);
            }
            self.kill_group();
            let status = self.child.wait()?;
            self.reaped = true;
            Ok(Some(status))
        }
        #[cfg(not(target_os = "linux"))]
        {
            let status = self.child.try_wait()?;
            self.reaped = status.is_some();
            Ok(status)
        }
    }

    #[cfg(target_os = "linux")]
    fn kill_group(&self) {
        unsafe { libc::kill(-(self.child.id() as libc::pid_t), libc::SIGKILL) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn test_child(mode: &str) -> Command {
        let mut command =
            crate::external_process::background_command(std::env::current_exe().unwrap());
        command.args([
            "--exact",
            "export_process::tests::process_fixture",
            "--nocapture",
        ]);
        command.env("AMV_EXPORT_PROCESS_TEST_MODE", mode);
        command
    }

    #[test]
    fn process_fixture() {
        match std::env::var("AMV_EXPORT_PROCESS_TEST_MODE").as_deref() {
            Ok("stalled") => thread::sleep(Duration::from_secs(30)),
            Ok("noise") => {
                let mut stderr = io::stderr().lock();
                writeln!(stderr, "TEST DIAGNOSTIC").unwrap();
                for _ in 0..256 {
                    stderr.write_all(&[b'x'; 8192]).unwrap();
                }
                std::process::exit(1);
            }
            Ok("descendants") => {
                let ready = std::env::var_os("AMV_EXPORT_PROCESS_TEST_READY").unwrap();
                thread::sleep(Duration::from_millis(150));
                let mut child = test_child("marker").spawn().unwrap();
                std::fs::write(ready, child.id().to_string()).unwrap();
                let _ = child.wait();
            }
            Ok("marker") => {
                let marker = std::env::var_os("AMV_EXPORT_PROCESS_TEST_MARKER").unwrap();
                thread::sleep(Duration::from_secs(2));
                std::fs::write(marker, b"descendant survived").unwrap();
            }
            _ => {}
        }
    }

    #[test]
    fn a_stalled_probe_is_terminated_by_its_deadline() {
        let start = Instant::now();
        let error = run(
            &mut test_child("stalled"),
            "FFprobe",
            Some(Duration::from_millis(200)),
            || Ok(()),
            |out| drain_bounded(out, 1024),
        )
        .unwrap_err();
        assert!(error.contains("FFprobe n’a pas répondu"), "{error}");
        assert!(start.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn cancelling_a_probe_stops_and_reaps_the_process_tree() {
        let directory =
            std::env::temp_dir().join(format!("amv-process-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let marker = directory.join("survived");
        let ready = directory.join("ready");
        let mut command = test_child("descendants");
        command.env("AMV_EXPORT_PROCESS_TEST_MARKER", &marker);
        command.env("AMV_EXPORT_PROCESS_TEST_READY", &ready);
        let error = run(
            &mut command,
            "FFprobe",
            Some(Duration::from_secs(5)),
            || {
                if ready.is_file() {
                    Err("cancelled in preparation".into())
                } else {
                    Ok(())
                }
            },
            |out| drain_bounded(out, 1024),
        )
        .unwrap_err();
        assert_eq!(error, "cancelled in preparation");
        let descendant_pid = std::fs::read_to_string(&ready)
            .unwrap()
            .parse::<u32>()
            .unwrap();
        #[cfg(windows)]
        {
            use windows::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
            use windows::Win32::System::Threading::{
                OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject,
            };
            if let Ok(handle) = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, descendant_pid) } {
                let status = unsafe { WaitForSingleObject(handle, 1_000) };
                let _ = unsafe { CloseHandle(handle) };
                assert_eq!(status, WAIT_OBJECT_0, "descendant still running");
            }
        }
        #[cfg(not(windows))]
        let _ = descendant_pid;
        assert!(!marker.exists());
        std::fs::remove_file(ready).unwrap();
        std::fs::remove_dir(directory).unwrap();
    }

    #[test]
    fn a_large_stderr_is_drained_and_reported_with_a_bounded_diagnostic() {
        let error = run(
            &mut test_child("noise"),
            "FFmpeg",
            Some(Duration::from_secs(5)),
            || Ok(()),
            |out| drain_bounded(out, 1024),
        )
        .unwrap_err();
        assert!(error.contains("TEST DIAGNOSTIC"), "{error}");
        assert!(error.contains("diagnostic tronqué"));
        assert!(error.chars().count() < 1_000);
    }
}

impl Drop for ManagedChild {
    fn drop(&mut self) {
        if !self.reaped {
            #[cfg(target_os = "linux")]
            self.kill_group();
            #[cfg(windows)]
            self.job.terminate();
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
        // On Windows the job handle also kills any remaining descendants.
    }
}

#[cfg(windows)]
mod windows_job {
    use std::io;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::process::Child;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject,
    };

    pub struct Job(OwnedHandle);

    impl Job {
        pub fn new() -> io::Result<Self> {
            let handle = unsafe { CreateJobObjectW(None, windows::core::PCWSTR::null()) }?;
            // CreateJobObjectW returned an owned, non-null Win32 handle.
            let job = Self(unsafe { OwnedHandle::from_raw_handle(handle.0) });
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            unsafe {
                SetInformationJobObject(
                    job.handle(),
                    JobObjectExtendedLimitInformation,
                    (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    std::mem::size_of_val(&limits) as u32,
                )
            }?;
            Ok(job)
        }

        fn handle(&self) -> HANDLE {
            HANDLE(self.0.as_raw_handle())
        }

        pub fn assign(&self, child: &Child) -> io::Result<()> {
            unsafe { AssignProcessToJobObject(self.handle(), HANDLE(child.as_raw_handle())) }?;
            Ok(())
        }

        pub fn terminate(&self) {
            let _ = unsafe { TerminateJobObject(self.handle(), 1) };
        }
    }
}

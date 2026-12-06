use crate::external_process::{background_command, media_command};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    io::{Read, Write},
    net::TcpListener,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tauri::{Manager, ipc::Channel};

use crate::{
    export_process::{ManagedChild, configure, drain_bounded, run},
    test_paths,
};

const MODEL_REVISION: &str = "b647a5938c8cf40d1c3553ddd9bf2892895f0110";
const RELEASE: &str = "b12757";
const MIN_CONTEXT: u32 = 4096;
const MAX_CONTEXT: u32 = 131_072;
const GIB: u64 = 1024_u64.pow(3);
const MODEL: Asset = Asset(
    "Qwen3.5-9B-Q4_K_M.gguf",
    5780090688,
    "8c4cc24f54473f3d4e080d4ec7fd2a40d0bbec0f94f3c807cd62694905357d54",
);
const VISION: Asset = Asset(
    "mmproj-F16.gguf",
    918165888,
    "2f7ce3652232b91c2220fad23f5b62d110f67e84bd5ed33a7d2bea82f8ee1d26",
);
const WIN_CPU: Asset = Asset(
    "llama-b12757-bin-win-cpu-x64.zip",
    25262139,
    "5482ac02398d674107b56b3b201485b15c9ee60c3b996f864c04f5367ece0c8d",
);
const LINUX_CPU: Asset = Asset(
    "llama-b12757-bin-ubuntu-x64.tar.gz",
    23425964,
    "99e34cc6a39f3afda735d43d76d15d6ead2297406cc9c0cf421b771fd3a1a84a",
);
const WIN_CUDA: &[Asset] = &[
    Asset(
        "llama-b12757-bin-win-cuda-12.4-x64.zip",
        357958021,
        "8719d1f0609d409c227638dc44c74d1c7bdb8cc3514d507bb72448f2d6dbad7b",
    ),
    Asset(
        "cudart-llama-bin-win-cuda-12.4-x64.zip",
        391443627,
        "8c79a9b226de4b3cacfd1f83d24f962d0773be79f1e7b75c6af4ded7e32ae1d6",
    ),
];
#[derive(Clone, Copy)]
struct Asset(&'static str, u64, &'static str);

fn assets(device: &str) -> Result<Vec<Asset>, String> {
    if !cfg!(target_arch = "x86_64") {
        return Err("unsupportedPlatform".into());
    }
    let runtime = match device {
        "cuda" if cfg!(windows) => WIN_CUDA.to_vec(),
        "cpu" if cfg!(windows) => vec![WIN_CPU],
        "cpu" if cfg!(target_os = "linux") => vec![LINUX_CPU],
        _ => return Err("unsupportedPlatform".into()),
    };
    Ok([vec![MODEL, VISION], runtime].concat())
}

struct Scratch(PathBuf);
impl Scratch {
    fn new(root: &Path) -> Result<Self, String> {
        fs::create_dir_all(root).map_err(|e| e.to_string())?;
        let path = root.join(format!(".working-{}", uuid::Uuid::new_v4()));
        let builder = fs::DirBuilder::new();
        #[cfg(unix)]
        let builder = {
            use std::os::unix::fs::DirBuilderExt;
            let mut builder = builder;
            builder.mode(0o700);
            builder
        };
        builder.create(&path).map_err(|e| e.to_string())?;
        Ok(Self(path))
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[derive(Default)]
pub(crate) struct AgentState {
    operation: Mutex<Option<Operation>>,
    server: Mutex<Option<Server>>,
    waiting_for_memory: AtomicBool,
}

struct Operation {
    id: String,
    cancel: Arc<AtomicBool>,
    project: Option<ProjectAccess>,
    loading: bool,
}

struct ProjectAccess {
    session_id: String,
    document_id: String,
    sources: HashSet<PathBuf>,
}

struct Server {
    id: String,
    device: String,
    idle: bool,
    ready: bool,
    resources: AgentResources,
    effective_context: u32,
    memory_risk: bool,
    process: ManagedChild,
    _runtime: Scratch,
    port: u16,
    key: String,
    deadline: Instant,
    last_request: Instant,
}

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Residency {
    Economy,
    #[default]
    Auto,
    Keep,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentResources {
    mode: Residency,
    idle_seconds: u64,
    #[serde(default)]
    context_tokens: Option<u32>,
}

impl Default for AgentResources {
    fn default() -> Self {
        Self {
            mode: Residency::Auto,
            idle_seconds: 90,
            context_tokens: None,
        }
    }
}

impl AgentState {
    fn begin(&self, id: &str, project: Option<ProjectAccess>) -> Result<Arc<AtomicBool>, String> {
        uuid::Uuid::parse_str(id).map_err(|_| "invalidRequest")?;
        let mut current = self.operation.lock().map_err(|_| "agentBusy")?;
        if current.is_some() {
            return Err("agentBusy".into());
        }
        let cancel = Arc::new(AtomicBool::new(false));
        *current = Some(Operation {
            id: id.into(),
            cancel: Arc::clone(&cancel),
            project,
            loading: false,
        });
        Ok(cancel)
    }

    fn authorize_project(
        &self,
        id: &str,
        session_id: &str,
        document_id: &str,
        source: Option<&Path>,
    ) -> Result<Arc<AtomicBool>, String> {
        let current = self.operation.lock().map_err(|_| "agentBusy")?;
        let operation = current
            .as_ref()
            .filter(|op| op.id == id)
            .ok_or("cancelled")?;
        check(&operation.cancel)?;
        let access = operation.project.as_ref().ok_or("invalidRequest")?;
        if access.session_id != session_id || access.document_id != document_id {
            return Err("invalidRequest".into());
        }
        if source.is_some_and(|path| !access.sources.contains(path)) {
            return Err("sourceUnavailable".into());
        }
        Ok(Arc::clone(&operation.cancel))
    }

    pub(crate) fn cancel_project(&self, session_id: &str) {
        let id = self.operation.lock().ok().and_then(|current| {
            let operation = current.as_ref()?;
            let project = operation.project.as_ref()?;
            (project.session_id == session_id).then(|| operation.id.clone())
        });
        if let Some(id) = id {
            self.stop(Some(&id));
        }
    }

    fn finish(&self, id: &str) {
        if let Ok(mut op) = self.operation.lock() {
            if op.as_ref().is_some_and(|active| active.id == id) {
                *op = None;
            }
        }
    }
    pub(crate) fn stop(&self, id: Option<&str>) {
        if id.is_none() {
            self.waiting_for_memory.store(false, Ordering::Relaxed);
        }
        if let Ok(op) = self.operation.lock() {
            if let Some(active) = op
                .as_ref()
                .filter(|active| id.is_none_or(|id| id == active.id))
            {
                active.cancel.store(true, Ordering::Relaxed);
            }
        }
        if let Ok(mut server) = self.server.lock() {
            if server
                .as_ref()
                .is_some_and(|server| id.is_none_or(|id| id == server.id))
            {
                if let Some(server) = server.take() {
                    let id = server.id.clone();
                    drop(server);
                    self.finish(&id);
                }
            }
        }
    }

    pub(crate) fn release_idle_cuda(&self) {
        if let Ok(mut slot) = self.server.lock() {
            if slot.as_ref().is_some_and(|server| {
                server.idle
                    && server.device == "cuda"
                    && !matches!(server.resources.mode, Residency::Keep)
            }) {
                slot.take();
            }
        }
    }

    fn release_idle(&self) {
        if let Ok(mut slot) = self.server.lock() {
            if slot.as_ref().is_some_and(|server| server.idle) {
                slot.take();
            }
        }
    }
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentUsage {
    prompt_tokens: u64,
    completion_tokens: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentRuntimeStatus {
    state: &'static str,
    device: Option<String>,
    context_tokens: Option<u32>,
    memory_risk: bool,
}

#[tauri::command]
pub(crate) fn agent_runtime_status(app: tauri::AppHandle) -> Result<AgentRuntimeStatus, String> {
    let state = app.state::<AgentState>();
    let loading = state
        .operation
        .lock()
        .map_err(|_| "agentBusy")?
        .as_ref()
        .is_some_and(|op| op.loading);
    let mut slot = state.server.lock().map_err(|_| "agentBusy")?;
    let running = slot.as_mut().is_some_and(|server| {
        server
            .process
            .try_wait()
            .is_ok_and(|status| status.is_none())
    });
    if !running && slot.as_ref().is_some_and(|server| server.idle) {
        slot.take();
    }
    let server = slot.as_ref().filter(|_| running);
    Ok(AgentRuntimeStatus {
        state: match server {
            Some(server) if server.ready && server.idle => "ready",
            Some(server) if server.ready => "active",
            _ if loading => "loading",
            _ if state.waiting_for_memory.load(Ordering::Relaxed) => "waiting",
            _ => "unloaded",
        },
        device: server.map(|item| item.device.clone()),
        context_tokens: server
            .filter(|item| item.ready)
            .map(|item| item.effective_context),
        memory_risk: server.is_some_and(|item| item.memory_risk),
    })
}

fn root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(test_paths::dir(app, "local-data")?
        .join("local-agent")
        .join(RELEASE))
}
fn check(cancel: &AtomicBool) -> Result<(), String> {
    if cancel.load(Ordering::Relaxed) {
        Err("cancelled".into())
    } else {
        Ok(())
    }
}
fn verify(path: &Path, asset: Asset, cancel: &AtomicBool) -> Result<(), String> {
    let metadata = fs::symlink_metadata(path).map_err(|_| "packMissing")?;
    if !metadata.file_type().is_file() || metadata.len() != asset.1 {
        return Err("packCorrupt".into());
    }
    let mut input = fs::File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0_u8; 1024 * 1024];
    loop {
        check(cancel)?;
        let read = input.read(&mut buffer).map_err(|e| e.to_string())?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    if format!("{:x}", hasher.finalize()) == asset.2 {
        Ok(())
    } else {
        Err("packCorrupt".into())
    }
}
fn present(root: &Path, asset: Asset) -> bool {
    fs::symlink_metadata(root.join(asset.0)).is_ok_and(|m| m.is_file() && m.len() == asset.1)
}
#[derive(Serialize)]
pub(crate) struct PackStatus {
    device: &'static str,
    bytes: u64,
    download_bytes: u64,
    installed: bool,
    recommended: bool,
    automatic_context: u32,
    estimated_context_budget: Option<u64>,
}
#[tauri::command]
pub(crate) async fn agent_status(app: tauri::AppHandle) -> Result<Vec<PackStatus>, String> {
    let root = root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let recommended = if crate::intelligence_settings::recommend_agent_cuda() {
            "cuda"
        } else {
            "cpu"
        };
        ["cpu", "cuda"]
            .into_iter()
            .filter_map(|device| {
                assets(device).ok().map(|list| {
                    let cuda = device == "cuda";
                    let budget = crate::intelligence_settings::agent_memory_budget(cuda);
                    let download_bytes = list
                        .iter()
                        .filter(|asset| !present(&root, **asset))
                        .map(|asset| asset.1)
                        .sum();
                    PackStatus {
                        device,
                        bytes: list.iter().map(|asset| asset.1).sum(),
                        download_bytes,
                        installed: download_bytes == 0,
                        recommended: device == recommended,
                        automatic_context: automatic_context(cuda, budget),
                        estimated_context_budget: estimated_context_budget(cuda, budget),
                    }
                })
            })
            .collect()
    })
    .await
    .map_err(|error| error.to_string())
}

#[derive(Serialize)]
pub(crate) struct InstallProgress {
    stage: &'static str,
    completed: u64,
    total: Option<u64>,
}

#[tauri::command]
pub(crate) async fn install_agent_pack(
    app: tauri::AppHandle,
    id: String,
    device: String,
    progress: Channel<InstallProgress>,
    verify_runtime: Option<bool>,
) -> Result<(), String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    let root = root(&app)?;
    let list = assets(&device)?;
    let cancel = app.state::<AgentState>().begin(&id, None)?;
    app.state::<AgentState>().release_idle();
    let report = progress.clone();
    let task_cancel = Arc::clone(&cancel);
    let task_root = root.clone();
    let task = tauri::async_runtime::spawn_blocking(move || {
        let root = task_root;
        let cancel = task_cancel;
        let scratch = Scratch::new(&root)?;
        let cache = root.join("pack-downloads");
        let total = list.iter().map(|asset| asset.1).sum();
        let mut completed = 0;
        let mut publish = Vec::new();
        for asset in list {
            check(&cancel)?;
            let target = root.join(asset.0);
            if verify(&target, asset, &cancel).is_ok() {
                completed += asset.1;
                continue;
            }
            let staged = scratch.0.join(asset.0);
            let url = if asset.0.ends_with(".gguf") {
                format!(
                    "https://huggingface.co/twoody/Qwen3.5-9B-GGUF/resolve/{MODEL_REVISION}/{}",
                    asset.0
                )
            } else {
                format!(
                    "https://github.com/ggml-org/llama.cpp/releases/download/{RELEASE}/{}",
                    asset.0
                )
            };
            crate::pack_download::fetch(
                &cache,
                "curl",
                &url,
                &staged,
                (asset.1, asset.2),
                Duration::from_secs(3600),
                &|| check(&cancel),
                |stage, bytes| {
                    let _ = report.send(InstallProgress {
                        stage,
                        completed: if stage == "download" {
                            completed + bytes
                        } else {
                            0
                        },
                        total: (stage == "download").then_some(total),
                    });
                },
            )?;
            completed += asset.1;
            publish.push((staged, target, asset.2));
        }
        check(&cancel)?;
        // Publish only verified files. Previously verified assets are shared by both variants.
        for (staged, target, digest) in publish {
            crate::publish_temp_file(&staged, &target).map_err(|error| error.to_string())?;
            crate::pack_download::forget(&cache, digest);
        }
        let _ = report.send(InstallProgress {
            stage: "download",
            completed,
            total: Some(total),
        });
        Ok::<_, String>(())
    })
    .await;
    let result = async {
        task.map_err(|error| error.to_string())??;
        if verify_runtime == Some(true) {
            let _ = progress.send(InstallProgress {
                stage: "verify",
                completed: 0,
                total: None,
            });
            let _gpu = if device == "cuda" {
                Some(crate::ai_torch_runtime::reserve()?)
            } else {
                None
            };
            let resources = AgentResources {
                mode: Residency::Economy,
                idle_seconds: 15,
                context_tokens: Some(MIN_CONTEXT),
            };
            let start_id = id.clone();
            let start_cancel = Arc::clone(&cancel);
            let mut server = tauri::async_runtime::spawn_blocking(move || {
                start(
                    &root,
                    start_id,
                    &device,
                    resources,
                    MIN_CONTEXT,
                    &start_cancel,
                )
            })
            .await
            .map_err(|error| error.to_string())??;
            ready_context(&mut server, &cancel).await?;
            let response = client()?
                .post(format!(
                    "http://127.0.0.1:{}/v1/chat/completions",
                    server.port
                ))
                .bearer_auth(&server.key)
                .timeout(Duration::from_secs(30))
                .json(&json!({
                    "model": "amv-local-agent", "stream": false, "max_tokens": 1,
                    "chat_template_kwargs": {"enable_thinking": false},
                    "messages": [{"role": "user", "content": "Reply with OK."}]
                }))
                .send()
                .await
                .map_err(|_| "runtimeFailed")?
                .error_for_status()
                .map_err(|_| "runtimeFailed")?
                .json::<Value>()
                .await
                .map_err(|_| "invalidReply")?;
            check(&cancel)?;
            if response
                .pointer("/usage/completion_tokens")
                .and_then(Value::as_u64)
                .unwrap_or_default()
                == 0
            {
                return Err("invalidReply".into());
            }
        }
        Ok(())
    }
    .await;
    app.state::<AgentState>().finish(&id);
    result
}

#[tauri::command]
pub(crate) async fn remove_agent_pack(app: tauri::AppHandle) -> Result<(), String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    let root = root(&app)?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        let id = uuid::Uuid::new_v4().to_string();
        let state = app.state::<AgentState>();
        state.begin(&id, None)?;
        state.release_idle();
        let result = (|| {
            if !root.exists() {
                return Ok(());
            }
            for asset in [MODEL, VISION, WIN_CPU, LINUX_CPU]
                .into_iter()
                .chain(WIN_CUDA.iter().copied())
            {
                crate::pack_download::forget(&root.join("pack-downloads"), asset.2);
                let path = root.join(asset.0);
                if path.exists() {
                    fs::remove_file(path).map_err(|e| e.to_string())?;
                }
            }
            Ok(())
        })();
        state.finish(&id);
        result
    })
    .await;
    result.map_err(|e| e.to_string())?
}

fn automatic_context(cuda: bool, budget: Option<u64>) -> u32 {
    let gib = budget.unwrap_or_default() / GIB;
    match (cuda, gib) {
        (true, 11..) | (false, 32..) => 32_768,
        (true, 9..) | (false, 24..) => 16_384,
        _ => 8192,
    }
}

fn estimated_context_budget(cuda: bool, budget: Option<u64>) -> Option<u64> {
    let headroom = if cuda { 8 * GIB } else { 14 * GIB };
    // Conservative allowance for KV cache and compute buffers, not a measurement.
    budget.map(|available| available.saturating_sub(headroom) / (64 * 1024))
}

fn start(
    root: &Path,
    id: String,
    device: &str,
    resources: AgentResources,
    context_cap: u32,
    cancel: &AtomicBool,
) -> Result<Server, String> {
    let list = assets(device)?;
    for asset in &list {
        verify(&root.join(asset.0), *asset, cancel)?;
    }
    let scratch = Scratch::new(root)?;
    for asset in &list[2..] {
        let mut extract = background_command("tar");
        extract
            .env_remove("TAR_OPTIONS")
            .current_dir(&scratch.0)
            .arg("-xf")
            .arg(root.join(asset.0));
        run(
            &mut extract,
            "llama.cpp archive",
            Some(Duration::from_secs(150)),
            || check(cancel),
            |stdout| drain_bounded(stdout, 1024),
        )?;
    }
    let name = if cfg!(windows) {
        "llama-server.exe"
    } else {
        "llama-server"
    };
    let mut executable = scratch.0.join(name);
    if !executable.is_file() {
        executable = fs::read_dir(&scratch.0)
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .map(|entry| entry.path().join(name))
            .find(|path| path.is_file())
            .ok_or("runtimeMissing")?;
    }
    let port = TcpListener::bind(("127.0.0.1", 0))
        .and_then(|socket| socket.local_addr())
        .map_err(|e| e.to_string())?
        .port();
    let key = uuid::Uuid::new_v4().to_string();
    let key_path = scratch.0.join("access-key");
    fs::File::create(&key_path)
        .and_then(|mut file| writeln!(file, "{key}"))
        .map_err(|e| e.to_string())?;
    let mut command = background_command(&executable);
    let cuda = device == "cuda";
    let budget = crate::intelligence_settings::agent_memory_budget(cuda);
    let context = resources
        .context_tokens
        .unwrap_or_else(|| automatic_context(cuda, budget))
        .min(context_cap);
    let full_cuda = cuda && budget.is_some_and(|bytes| bytes >= 8 * GIB);
    let memory_risk =
        estimated_context_budget(cuda, budget).is_some_and(|tokens| tokens < u64::from(context));
    command.current_dir(executable.parent().ok_or("runtimeMissing")?);
    for (name, _) in std::env::vars_os() {
        let value = name.to_string_lossy().to_ascii_uppercase();
        if value.starts_with("LLAMA_") || value.starts_with("GGML_") || value == "HF_TOKEN" {
            command.env_remove(name);
        }
    }
    #[cfg(target_os = "linux")]
    command.env(
        "LD_LIBRARY_PATH",
        executable.parent().ok_or("runtimeMissing")?,
    );
    command
        .args(["--host", "127.0.0.1", "--port"])
        .arg(port.to_string())
        .arg("--api-key-file")
        .arg(key_path)
        .args([
            "--no-webui",
            "--no-slots",
            "--jinja",
            "--alias",
            "amv-local-agent",
            "--ctx-size",
        ])
        .arg(context.to_string())
        .args([
            "--no-context-shift",
            "--parallel",
            "1",
            "--n-gpu-layers",
            if full_cuda {
                "99"
            } else if device == "cuda" {
                "22"
            } else {
                "0"
            },
        ])
        .arg("--model")
        .arg(root.join(MODEL.0))
        .arg("--mmproj")
        .arg(root.join(VISION.0))
        .stdin(Stdio::null())
        .stdout(Stdio::null());
    if !full_cuda {
        command.arg("--no-mmproj-offload");
    }
    let log = fs::File::create(scratch.0.join("llama.log")).map_err(|e| e.to_string())?;
    command.stderr(log);
    check(cancel)?;
    configure(&mut command);
    let process = ManagedChild::spawn(&mut command).map_err(|e| e.to_string())?;
    Ok(Server {
        id,
        device: device.into(),
        idle: false,
        ready: false,
        resources,
        effective_context: context,
        memory_risk,
        process,
        _runtime: scratch,
        port,
        key,
        deadline: Instant::now() + Duration::from_secs(480),
        last_request: Instant::now(),
    })
}

fn startup_failure(server: &Server) -> String {
    let log = fs::File::open(server._runtime.0.join("llama.log"))
        .ok()
        .and_then(|file| {
            let mut bytes = Vec::new();
            file.take(256_000).read_to_end(&mut bytes).ok()?;
            Some(String::from_utf8_lossy(&bytes).to_ascii_lowercase())
        })
        .unwrap_or_default();
    if [
        "out of memory",
        "failed to allocate",
        "could not allocate",
        "allocation failed",
        "not enough memory",
        "insufficient memory",
    ]
    .iter()
    .any(|message| log.contains(message))
    {
        "agentMemoryPressure".into()
    } else {
        "runtimeFailed".into()
    }
}

async fn ready_context(server: &mut Server, cancel: &AtomicBool) -> Result<u32, String> {
    let client = client()?;
    let started = Instant::now();
    loop {
        check(cancel)?;
        if !server
            .process
            .try_wait()
            .is_ok_and(|status| status.is_none())
        {
            return Err(startup_failure(server));
        }
        if let Ok(response) = client
            .get(format!("http://127.0.0.1:{}/props", server.port))
            .bearer_auth(&server.key)
            .timeout(Duration::from_secs(2))
            .send()
            .await
        {
            if response.status().is_success() {
                let props = response
                    .json::<Value>()
                    .await
                    .map_err(|_| "runtimeFailed")?;
                return props
                    .pointer("/default_generation_settings/n_ctx")
                    .and_then(Value::as_u64)
                    .and_then(|size| u32::try_from(size).ok())
                    .filter(|size| *size > 0)
                    .ok_or_else(|| "runtimeFailed".into());
            }
        }
        if started.elapsed() > Duration::from_secs(90) {
            return Err("runtimeFailed".into());
        }
        let _ =
            tauri::async_runtime::spawn_blocking(|| std::thread::sleep(Duration::from_millis(200)))
                .await;
    }
}

fn client() -> Result<reqwest::Client, String> {
    // The updater enables reqwest's rustls backend without a built-in provider.
    // The loopback client must also work before the updater has ever made a request.
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        #[expect(deprecated, reason = "Use the provider selected by the updater")]
        let provider = rustls::crypto::ring::default_provider();
        let _ = provider.install_default();
    }
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(2))
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn start_agent(
    app: tauri::AppHandle,
    id: String,
    device: String,
    session_id: String,
    document_id: String,
    sources: Vec<String>,
    resources: Option<AgentResources>,
) -> Result<u32, String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    let sessions = app.state::<crate::ProjectSessions>();
    crate::resolve_project_session(&sessions, &session_id, &document_id)?;
    let access = ProjectAccess {
        session_id,
        document_id,
        sources: HashSet::new(),
    };
    load_runtime(app.clone(), id, device, resources, Some(access), sources).await
}

#[tauri::command]
pub(crate) async fn preload_agent(
    app: tauri::AppHandle,
    id: String,
    device: String,
    resources: Option<AgentResources>,
) -> Result<(), String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    load_runtime(app.clone(), id.clone(), device, resources, None, Vec::new()).await?;
    finish_agent(app, id).await
}

#[tauri::command]
pub(crate) async fn unload_agent(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AgentState>();
        state.release_idle();
        state.waiting_for_memory.store(false, Ordering::Relaxed);
    })
    .await
    .map_err(|error| error.to_string())
}

async fn load_runtime(
    app: tauri::AppHandle,
    id: String,
    device: String,
    resources: Option<AgentResources>,
    project: Option<ProjectAccess>,
    sources: Vec<String>,
) -> Result<u32, String> {
    let root = root(&app)?;
    assets(&device)?;
    let mut resources = resources.unwrap_or_default();
    resources.idle_seconds = resources.idle_seconds.clamp(15, 900);
    if resources
        .context_tokens
        .is_some_and(|tokens| !(MIN_CONTEXT..=MAX_CONTEXT).contains(&tokens))
    {
        return Err("invalidContext".into());
    }
    let state = app.state::<AgentState>();
    let media_session = project.as_ref().map(|access| access.session_id.clone());
    let cancel = state.begin(&id, project)?;
    state.waiting_for_memory.store(false, Ordering::Relaxed);
    let result = async {
        if let Some(operation) = state.operation.lock().map_err(|_| "agentBusy")?.as_mut() {
            operation.loading = true;
        }
        let source_cancel = Arc::clone(&cancel);
        let media_app = app.clone();
        let sources = tauri::async_runtime::spawn_blocking(move || {
            let mut allowed_sources = HashSet::new();
            for source in sources {
                check(&source_cancel)?;
                if media_session.as_deref().is_none_or(|session| {
                    crate::require_media_reference(&media_app, session, &source).is_err()
                }) {
                    continue;
                }
                let source = PathBuf::from(source);
                if let Ok(path) = crate::canonical_video_preview_path(&source) {
                    allowed_sources.insert(source);
                    allowed_sources.insert(path);
                }
            }
            Ok::<_, String>(allowed_sources)
        })
        .await
        .map_err(|e| e.to_string())??;
        {
            let mut current = state.operation.lock().map_err(|_| "agentBusy")?;
            let operation = current
                .as_mut()
                .filter(|operation| operation.id == id)
                .ok_or("cancelled")?;
            if let Some(access) = &mut operation.project {
                let sessions = app.state::<crate::ProjectSessions>();
                crate::resolve_project_session(&sessions, &access.session_id, &access.document_id)?;
                access.sources = sources;
            }
        }
        let cached = state.server.lock().map_err(|_| "agentBusy")?.take();
        let cached = cached.filter(|server| {
            server.idle
                && server.device == device
                && server.ready
                && server.resources.context_tokens == resources.context_tokens
        });
        let mut server = if let Some(mut server) = cached {
            if server
                .process
                .try_wait()
                .is_ok_and(|status| status.is_none())
            {
                Some(server)
            } else {
                None
            }
        } else {
            None
        };
        let mut context_cap = MAX_CONTEXT;
        while server.is_none() {
            check(&cancel)?;
            let _gpu = if device == "cuda" {
                let reservation =
                    crate::ai_torch_runtime::reserve().map_err(|_| "agentResourceBusy")?;
                crate::analysis_worker::CUTS.retire();
                crate::analysis_worker::SEMANTIC.retire();
                crate::analysis_worker::TAGGER.retire();
                Some(reservation)
            } else {
                None
            };
            let (path, start_id, device, flag) = (
                root.clone(),
                id.clone(),
                device.clone(),
                Arc::clone(&cancel),
            );
            let mut candidate = tauri::async_runtime::spawn_blocking(move || {
                start(&path, start_id, &device, resources, context_cap, &flag)
            })
            .await
            .map_err(|error| error.to_string())??;
            match ready_context(&mut candidate, &cancel).await {
                Ok(context) => {
                    candidate.effective_context = context;
                    server = Some(candidate);
                }
                Err(error)
                    if error == "agentMemoryPressure"
                        && resources.context_tokens.is_none()
                        && context_cap == MAX_CONTEXT
                        && candidate.effective_context > MIN_CONTEXT =>
                {
                    context_cap = if candidate.effective_context > 8192 {
                        8192
                    } else {
                        MIN_CONTEXT
                    };
                }
                Err(error) => return Err(error),
            }
        }
        let mut server = server.ok_or("runtimeFailed")?;
        server.id = id.clone();
        server.idle = false;
        server.resources = resources;
        server.deadline = Instant::now() + Duration::from_secs(480);
        server.last_request = Instant::now();
        server.ready = true;
        let context = server.effective_context;
        {
            let mut slot = state.server.lock().map_err(|_| "agentBusy")?;
            check(&cancel)?;
            *slot = Some(server);
        }
        if let Some(operation) = state
            .operation
            .lock()
            .map_err(|_| "agentBusy")?
            .as_mut()
            .filter(|op| op.id == id)
        {
            operation.loading = false;
        }
        let expire_app = app.clone();
        let expire_id = id.clone();
        let expiry_flag = Arc::clone(&cancel);
        std::thread::spawn(move || {
            let state = expire_app.state::<AgentState>();
            while check(&expiry_flag).is_ok() {
                std::thread::sleep(Duration::from_secs(1));
                if check(&expiry_flag).is_err() {
                    break;
                }
                let expired = state.server.lock().ok().and_then(|slot| {
                    slot.as_ref()
                        .filter(|server| {
                            server.id == expire_id
                                && !(server.idle
                                    && matches!(server.resources.mode, Residency::Keep))
                        })
                        .map(|server| {
                            if server.idle {
                                server.last_request.elapsed()
                                    >= Duration::from_secs(server.resources.idle_seconds)
                            } else {
                                Instant::now() >= server.deadline
                            }
                        })
                });
                match expired {
                    Some(false) => (),
                    Some(true) => {
                        state.stop(Some(&expire_id));
                        break;
                    }
                    None => break,
                }
            }
        });
        Ok(context)
    }
    .await;
    if let Err(error) = &result {
        state.waiting_for_memory.store(
            matches!(error.as_str(), "agentMemoryPressure" | "agentResourceBusy"),
            Ordering::Relaxed,
        );
        state.stop(Some(&id));
        state.finish(&id);
    }
    result
}

#[tauri::command]
pub(crate) async fn finish_agent(app: tauri::AppHandle, id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AgentState>();
        let mut slot = state.server.lock().map_err(|_| "agentBusy")?;
        if let Some(server) = slot
            .as_mut()
            .filter(|server| server.id == id && !server.idle)
        {
            if matches!(server.resources.mode, Residency::Economy) {
                slot.take();
            } else {
                server.idle = true;
                server.last_request = Instant::now();
            }
        }
        state.finish(&id);
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn stop_agent(app: tauri::AppHandle, id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<AgentState>().stop(Some(&id)))
        .await
        .map_err(|e| e.to_string())
}

fn valid_images(value: &Value) -> bool {
    match value {
        Value::Array(values) => values.iter().all(valid_images),
        Value::Object(object) => {
            if let Some(image) = object.get("image_url") {
                let Some(url) = image.get("url").and_then(Value::as_str) else {
                    return false;
                };
                let Some(bytes) = url.strip_prefix("data:image/jpeg;base64,") else {
                    return false;
                };
                if bytes.len() > 350_000
                    || bytes.is_empty()
                    || !bytes
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
                {
                    return false;
                }
            }
            object.values().all(valid_images)
        }
        _ => true,
    }
}

fn valid_messages(messages: &[Value]) -> bool {
    messages.iter().all(|message| {
        matches!(
            message.get("role").and_then(Value::as_str),
            Some("system" | "user" | "assistant" | "tool")
        ) && match message.get("content") {
            Some(Value::Array(parts)) => {
                parts.len() <= 7
                    && parts.iter().all(|part| {
                        if !part.as_object().is_some_and(|object| object.len() == 2) {
                            return false;
                        }
                        match part.get("type").and_then(Value::as_str) {
                            Some("text") => part.get("text").is_some_and(Value::is_string),
                            Some("image_url") => {
                                part.get("image_url")
                                    .and_then(Value::as_object)
                                    .is_some_and(|object| object.len() == 1)
                                    && valid_images(part)
                            }
                            _ => false,
                        }
                    })
            }
            Some(Value::String(_) | Value::Null) => true,
            _ => false,
        }
    })
}

#[tauri::command]
pub(crate) async fn agent_completion(
    app: tauri::AppHandle,
    id: String,
    session_id: String,
    document_id: String,
    messages: Vec<Value>,
    tools: Vec<Value>,
    schema: Option<Value>,
) -> Result<AgentCompletion, String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    let state = app.state::<AgentState>();
    state.authorize_project(&id, &session_id, &document_id, None)?;
    let (port, key, cuda) = {
        let mut guard = state.server.lock().map_err(|_| "agentBusy")?;
        let server = guard
            .as_mut()
            .filter(|server| server.id == id && !server.idle && Instant::now() < server.deadline)
            .ok_or("runtimeMissing")?;
        server.last_request = Instant::now();
        (server.port, server.key.clone(), server.device == "cuda")
    };
    let _gpu = if cuda {
        Some(crate::ai_torch_runtime::reserve().map_err(|_| "agentResourceBusy")?)
    } else {
        None
    };
    completion(port, &key, &messages, &tools, schema.as_ref()).await
}

#[derive(Serialize)]
pub(crate) struct AgentCompletion {
    message: Value,
    usage: Option<AgentUsage>,
}

async fn completion(
    port: u16,
    key: &str,
    messages: &[Value],
    tools: &[Value],
    schema: Option<&Value>,
) -> Result<AgentCompletion, String> {
    if messages.len() > 58 || tools.len() > 25 || !valid_messages(messages) {
        return Err("invalidRequest".into());
    }
    let mut body = json!({"model": "amv-local-agent", "messages": messages, "stream": false, "temperature": 0.1,
        "max_tokens": 768, "chat_template_kwargs": {"enable_thinking": false}, "parallel_tool_calls": false});
    if let Some(schema) = schema {
        if !tools.is_empty()
            || schema.get("type").and_then(Value::as_str) != Some("object")
            || schema.to_string().len() > 8_192
        {
            return Err("invalidRequest".into());
        }
        body["response_format"] = json!({"type": "json_object", "schema": schema});
        body["max_tokens"] = json!(1024);
    } else if !tools.is_empty() {
        body["tools"] = json!(tools);
    }
    if body.to_string().len() > 4_000_000 {
        return Err("invalidRequest".into());
    }
    let mut response = client()?
        .post(format!("http://127.0.0.1:{port}/v1/chat/completions"))
        .bearer_auth(key)
        .json(&body)
        .send()
        .await
        .map_err(|_| "runtimeFailed")?;
    let status = response.status();
    let mut output = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "runtimeFailed")? {
        if output.len() + chunk.len() > 256_000 {
            return Err("invalidReply".into());
        }
        output.extend(chunk);
    }
    if !status.is_success() {
        let body = serde_json::from_slice(&output).unwrap_or(Value::Null);
        return Err(completion_error(status.as_u16(), &body));
    }
    let reply: Value = serde_json::from_slice(&output).map_err(|_| "invalidReply")?;
    let mut message = reply
        .pointer("/choices/0/message")
        .filter(|message| message.is_object())
        .cloned()
        .ok_or_else(|| "invalidReply".to_string())?;
    if let Some(fields) = message.as_object_mut() {
        fields.remove("reasoning_content");
        fields.remove("reasoning");
    }
    let usage = reply
        .pointer("/usage/prompt_tokens")
        .and_then(Value::as_u64)
        .zip(
            reply
                .pointer("/usage/completion_tokens")
                .and_then(Value::as_u64),
        )
        .map(|(prompt_tokens, completion_tokens)| AgentUsage {
            prompt_tokens,
            completion_tokens,
        });
    Ok(AgentCompletion { message, usage })
}

fn completion_error(status: u16, body: &Value) -> String {
    let label = format!("llama.cpp HTTP {status}");
    let error = &body["error"];
    let message = error["message"].as_str().unwrap_or_default();
    if matches!(
        error["type"].as_str(),
        Some("out_of_memory" | "allocation_error")
    ) || message.to_ascii_lowercase().contains("out of memory")
    {
        return "agentMemoryPressure".into();
    }
    if let (Some(prompt), Some(context)) =
        (error["n_prompt_tokens"].as_u64(), error["n_ctx"].as_u64())
    {
        return format!("{label} (context: {prompt}/{context} tokens)");
    }
    // The local server may include prompt fragments, paths or template inputs.
    // Keep diagnostics actionable without copying those values into the transcript.
    let detail = match error["type"].as_str() {
        Some("exceed_context_size_error") => "context",
        _ if message.contains("context size") || message.contains("context window") => "context",
        _ if message.contains("schema") || message.contains("grammar") => "response schema",
        _ if message.contains("image") || message.contains("multimodal") => "multimodal input",
        _ if message.contains("template") || message.contains("tool") => {
            "chat template or tool exchange"
        }
        _ => return label,
    };
    format!("{label} ({detail})")
}

#[tauri::command]
pub(crate) async fn agent_frames(
    app: tauri::AppHandle,
    id: String,
    session_id: String,
    document_id: String,
    source: String,
    timestamps_us: Vec<i64>,
) -> Result<AgentFrameBatch, String> {
    let _work = crate::app_updates::AppUpdates::begin_work(&app)?;
    if timestamps_us.len() > 6 {
        return Err("invalidRequest".into());
    }
    let state = app.state::<AgentState>();
    let source = Path::new(&source);
    state.authorize_project(&id, &session_id, &document_id, Some(source))?;
    crate::resolve_project_session(
        &app.state::<crate::ProjectSessions>(),
        &session_id,
        &document_id,
    )?;
    crate::require_media_reference(&app, &session_id, &source.to_string_lossy())?;
    let source = crate::canonical_video_preview_path(source)?;
    let cancel = state.authorize_project(&id, &session_id, &document_id, Some(&source))?;
    if !crate::media_is_authorized(&app, &source, &session_id) {
        return Err("sourceUnavailable".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        check(&cancel)?;
        let stamp = || {
            let metadata = source.metadata()?;
            Ok::<_, std::io::Error>(format!("{}:{:?}", metadata.len(), metadata.modified()?))
        };
        let revision = stamp().map_err(|_| "sourceUnavailable")?;
        if timestamps_us.is_empty() {
            return Ok(AgentFrameBatch {
                revision,
                images: Vec::new(),
            });
        }
        let layout = crate::shot_analysis::semantic_source(&app, &source)?;
        if !timestamps_us.iter().all(|timestamp| {
            layout
                .scenes
                .iter()
                .any(|scene| scene.start_us <= *timestamp && *timestamp < scene.end_us)
        }) {
            return Err("sourceUnavailable".into());
        }
        let images = timestamps_us
            .into_iter()
            .map(|timestamp| extract_frame(&source, timestamp, &cancel))
            .collect::<Result<Vec<_>, _>>()?;
        if stamp().map_err(|_| "sourceUnavailable")? != revision {
            return Err("sourceUnavailable".into());
        }
        Ok(AgentFrameBatch { revision, images })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub(crate) struct AgentFrameBatch {
    revision: String,
    images: Vec<String>,
}

fn extract_frame(source: &Path, timestamp: i64, cancel: &AtomicBool) -> Result<String, String> {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    let mut command = media_command("ffmpeg")?;
    command
        .args(["-hide_banner", "-loglevel", "error", "-ss"])
        .arg(format!(
            "{}.{:06}",
            timestamp / 1_000_000,
            timestamp % 1_000_000
        ))
        .args(crate::shot_analysis::INPUT_OPTIONS)
        .arg("-i")
        .arg(source)
        .args([
            "-an",
            "-sn",
            "-frames:v",
            "1",
            "-vf",
            "scale=320:320:force_original_aspect_ratio=decrease:force_divisible_by=2",
            "-f",
            "image2pipe",
            "-c:v",
            "mjpeg",
            "-threads",
            "1",
            "pipe:1",
        ]);
    let (jpeg, truncated) = run(
        &mut command,
        "FFmpeg",
        Some(Duration::from_secs(8)),
        || check(cancel),
        |stdout| drain_bounded(stdout, 200_000),
    )?;
    if truncated || !jpeg.starts_with(&[0xff, 0xd8]) {
        return Err("sourceUnavailable".into());
    }
    Ok(format!("data:image/jpeg;base64,{}", STANDARD.encode(jpeg)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_client_starts_without_an_update_check() {
        assert!(client().is_ok());
    }

    #[test]
    fn completion_diagnostics_report_context_without_echoing_model_inputs() {
        let body = json!({"error":{"type":"exceed_context_size_error","message":"private prompt","n_prompt_tokens":11452,"n_ctx":8192}});
        assert_eq!(
            completion_error(400, &body),
            "llama.cpp HTTP 400 (context: 11452/8192 tokens)"
        );
        let body = json!({"error":{"message":"tool failed for /private/source.mp4"}});
        assert_eq!(
            completion_error(400, &body),
            "llama.cpp HTTP 400 (chat template or tool exchange)"
        );
    }

    #[test]
    fn automatic_context_leaves_headroom_on_smaller_systems() {
        assert_eq!(automatic_context(true, Some(8 * GIB)), 8192);
        assert_eq!(automatic_context(true, Some(10 * GIB)), 16_384);
        assert_eq!(automatic_context(true, Some(13 * GIB)), 32_768);
        assert_eq!(automatic_context(false, Some(16 * GIB)), 8192);
    }

    #[test]
    fn refuses_remote_or_file_media_in_agent_messages() {
        let messages = |url: &str| {
            [json!({"role":"user", "content":[
                {"type":"text","text":"Analyse ces images"},
                {"type":"image_url","image_url":{"url":url}}
            ]})]
        };
        assert!(valid_messages(&messages("data:image/jpeg;base64,ZW1wdHk=")));
        assert!(!valid_messages(&messages("http://127.0.0.1:8080/data")));
        assert!(!valid_messages(&messages("file:///private.mp4")));
        assert!(!valid_messages(&[json!({"role":"user","content":[
            {"type":"input_audio","input_audio":{"url":"https://example.com/audio.wav"}}
        ]})]));
    }

    #[test]
    fn refuses_unpinned_or_truncated_artifacts_and_cancels_hashing() {
        let dir = Scratch::new(&std::env::temp_dir()).unwrap();
        let data = b"abc";
        let path = dir.0.join("fixture");
        let asset = Asset(
            "fixture",
            3,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        );
        fs::write(&path, data).unwrap();
        let cancelled = AtomicBool::new(false);
        assert!(verify(&path, asset, &cancelled).is_ok());
        fs::write(&path, b"xyz").unwrap();
        assert_eq!(verify(&path, asset, &cancelled).unwrap_err(), "packCorrupt");
        fs::write(&path, data).unwrap();
        cancelled.store(true, Ordering::Relaxed);
        assert_eq!(verify(&path, asset, &cancelled).unwrap_err(), "cancelled");
    }

    #[test]
    fn stopping_one_operation_does_not_cancel_another_id() {
        let state = AgentState::default();
        let id = uuid::Uuid::new_v4().to_string();
        let another = uuid::Uuid::new_v4().to_string();
        let flag = state.begin(&id, None).unwrap();
        assert!(state.begin(&another, None).is_err());
        state.stop(Some(&another));
        assert!(check(&flag).is_ok());
        state.stop(Some(&id));
        assert!(check(&flag).is_err());
        state.finish(&id);
        assert!(state.begin(&another, None).is_ok());
    }

    #[test]
    fn project_access_denies_other_sessions_documents_and_sources() {
        let state = AgentState::default();
        let id = uuid::Uuid::new_v4().to_string();
        let source = PathBuf::from("first.mp4");
        let cancel = state
            .begin(
                &id,
                Some(ProjectAccess {
                    session_id: "first-session".into(),
                    document_id: "first-document".into(),
                    sources: HashSet::from([source.clone()]),
                }),
            )
            .unwrap();
        assert!(
            state
                .authorize_project(&id, "first-session", "first-document", Some(&source))
                .is_ok()
        );
        assert!(
            state
                .authorize_project(&id, "other-session", "first-document", None)
                .is_err()
        );
        assert!(
            state
                .authorize_project(&id, "first-session", "other-document", None)
                .is_err()
        );
        assert!(
            state
                .authorize_project(
                    &id,
                    "first-session",
                    "first-document",
                    Some(Path::new("second.mp4"))
                )
                .is_err()
        );
        state.cancel_project("other-session");
        assert!(check(&cancel).is_ok());
        state.cancel_project("first-session");
        assert!(check(&cancel).is_err());
        assert!(
            state
                .authorize_project(&id, "first-session", "first-document", Some(&source))
                .is_err()
        );
    }

    fn gpu_memory() -> Option<Vec<u64>> {
        let result = background_command("nvidia-smi")
            .args(["--query-gpu=memory.used", "--format=csv,noheader,nounits"])
            .output()
            .ok()?;
        if !result.status.success() {
            return None;
        }
        String::from_utf8_lossy(&result.stdout)
            .lines()
            .map(|line| line.trim().parse::<u64>().ok())
            .collect()
    }

    fn process_memory(pid: u32) -> Option<u64> {
        #[cfg(target_os = "linux")]
        {
            fs::read_to_string(format!("/proc/{pid}/status"))
                .ok()?
                .lines()
                .find_map(|line| {
                    line.strip_prefix("VmRSS:")
                        .and_then(|value| value.split_ascii_whitespace().next())?
                        .parse::<u64>()
                        .ok()
                })
                .map(|kib| kib * 1024)
        }
        #[cfg(windows)]
        {
            let metrics = background_command("powershell.exe")
                .args(["-NoProfile", "-Command"])
                .arg(format!("(Get-Process -Id {pid}).WorkingSet64"))
                .output()
                .ok()?;
            String::from_utf8_lossy(&metrics.stdout).trim().parse().ok()
        }
        #[cfg(not(any(windows, target_os = "linux")))]
        {
            let _ = pid;
            None
        }
    }

    #[cfg(windows)]
    fn process_cpu_ms(pid: u32) -> Option<u64> {
        let metrics = background_command("powershell.exe")
            .args(["-NoProfile", "-Command"])
            .arg(format!(
                "[long](Get-Process -Id {pid}).TotalProcessorTime.TotalMilliseconds"
            ))
            .output()
            .ok()?;
        String::from_utf8_lossy(&metrics.stdout).trim().parse().ok()
    }

    #[test]
    #[ignore = "requires a verified optional pack and a designated local QA video"]
    fn live_agent_benchmark() {
        let root = PathBuf::from(
            std::env::var_os("AMV_AGENT_BENCH_PACK").expect("path to the prepared b12757 pack"),
        );
        let source = PathBuf::from(
            std::env::var_os("AMV_AGENT_BENCH_VIDEO").expect("path to a QA video >= 2 s"),
        );
        let device = std::env::var("AMV_AGENT_BENCH_DEVICE").unwrap_or_else(|_| "cpu".into());
        let cancel = AtomicBool::new(false);
        let baseline = gpu_memory();
        let started = Instant::now();
        let context = std::env::var("AMV_AGENT_BENCH_CONTEXT")
            .ok()
            .map(|value| value.parse::<u32>().unwrap())
            .unwrap_or(8192);
        let resources = AgentResources {
            context_tokens: Some(context),
            ..Default::default()
        };
        let mut server = start(
            &root,
            uuid::Uuid::new_v4().to_string(),
            &device,
            resources,
            MAX_CONTEXT,
            &cancel,
        )
        .unwrap();
        let pid = server.process.child.id();
        let mut image_ms = 0;
        let mut tool_calls = 0;
        let mut tokens_ms = 0;
        let mut final_answer = false;
        let mut peak_gpu = None;
        let mut invalid_calls = 0;
        let capacity_only = std::env::var_os("AMV_AGENT_BENCH_CAPACITY_ONLY").is_some();
        tauri::async_runtime::block_on(async {
            let effective = ready_context(&mut server, &cancel).await.unwrap();
            if [4096, 8192, 16384, 32768, 65536, 131072].contains(&context) {
                assert_eq!(effective, context);
            } else {
                assert!(effective.abs_diff(context) < 1024);
            }
            eprintln!(
                "context={context} effective={effective} loading_ms={} model={:?} device={device} rss_bytes={:?}",
                started.elapsed().as_millis(),
                MODEL.0,
                process_memory(pid)
            );
            if std::env::var_os("AMV_AGENT_BENCH_RECOVERY").is_some() {
                let overlong =
                    [json!({"role":"user","content":" plan".repeat(effective as usize + 64)})];
                let failure = completion(server.port, &server.key, &overlong, &[], None)
                    .await
                    .err()
                    .unwrap();
                assert!(failure.contains("(context"), "{failure}");
                let fresh =
                    [json!({"role":"user","content":"Réponds uniquement par le mot vert."})];
                let hot = Instant::now();
                let reply = completion(server.port, &server.key, &fresh, &[], None)
                    .await
                    .unwrap();
                assert_eq!(
                    reply.message["content"]
                        .as_str()
                        .unwrap()
                        .trim()
                        .to_lowercase(),
                    "vert"
                );
                assert!(reply.usage.unwrap().prompt_tokens < 100);
                assert!(server.process.try_wait().unwrap().is_none());
                assert_eq!(server.process.child.id(), pid);
                eprintln!(
                    "overflow={failure} fresh_chat_ms={} warm_pid_unchanged=true vram_mib={:?}",
                    hot.elapsed().as_millis(),
                    gpu_memory()
                );
            }
            if capacity_only {
                return;
            }
            let long_prompt = format!(
                "Ignore cette répétition : {}. Retrouve la couleur de la voiture : bleu. Donne seulement la couleur.",
                " plan".repeat((context as usize * 3) / 4)
            );
            let long_messages = [json!({"role":"user","content":long_prompt})];
            let prefill = Instant::now();
            let measured = completion(server.port, &server.key, &long_messages, &[], None)
                .await
                .unwrap();
            let usage = measured.usage.unwrap();
            assert!(usage.prompt_tokens > u64::from(context / 2));
            assert!(
                measured.message["content"]
                    .as_str()
                    .is_some_and(|text| text.to_lowercase().contains("bleu"))
            );
            eprintln!(
                "long_prompt_tokens={} completion_tokens={} long_request_ms={} vram_mib={:?}",
                usage.prompt_tokens,
                usage.completion_tokens,
                prefill.elapsed().as_millis(),
                gpu_memory()
            );
            let tools: Vec<_> = [
                ("timeline", "Lire la timeline de test"),
                ("inspect_scene", "Recevoir les images horodatées du premier extrait"),
            ].into_iter().map(|(name, description)| json!({"type":"function","function":{
                "name":name,"description":description,"parameters":{"type":"object","properties":{},"additionalProperties":false}
            }})).collect();
            let mut messages = vec![
                json!({"role":"system","content":"Tu es un assistant de montage. Consulte les outils avant de répondre. Réponds en français."}),
                json!({"role":"user","content":"Lis la timeline, puis examine les images du premier extrait. Propose une transition motivée en t’appuyant sur ce que tu vois."}),
            ];
            for _ in 0..6 {
                let inference = Instant::now();
                let result = completion(server.port, &server.key, &messages, &tools, None)
                    .await
                    .unwrap();
                let elapsed = inference.elapsed().as_millis();
                tokens_ms += elapsed;
                let usage = result.usage.unwrap();
                eprintln!(
                    "warm_request_ms={elapsed} prompt_tokens={} completion_tokens={}",
                    usage.prompt_tokens, usage.completion_tokens
                );
                let mut reply = result.message;
                if let Some(measured) = gpu_memory() {
                    peak_gpu = Some(measured);
                }
                let calls = reply
                    .get("tool_calls")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                if calls.is_empty() {
                    final_answer = reply
                        .get("content")
                        .and_then(Value::as_str)
                        .is_some_and(|text| !text.trim().is_empty());
                    break;
                }
                reply
                    .as_object_mut()
                    .unwrap()
                    .insert("role".into(), json!("assistant"));
                messages.push(reply);
                let mut image_message = None;
                for call in calls {
                    let id = &call["id"];
                    let name = call
                        .pointer("/function/name")
                        .and_then(Value::as_str)
                        .unwrap();
                    let data = match name {
                        "timeline" => {
                            json!({"tracks":[{"name":"V1","clips":[{"id":"test","start_seconds":0,"duration_seconds":2}]}]})
                        }
                        "inspect_scene" => {
                            let extraction = Instant::now();
                            let mut images = vec![
                                json!({"type":"text","text":"Images de la même source, à 0,25 s, 0,75 s et 1,5 s."}),
                            ];
                            for time in [250_000, 750_000, 1_500_000] {
                                images.push(json!({"type":"image_url","image_url":{"url":extract_frame(&source,time,&cancel).unwrap()}}));
                            }
                            image_ms += extraction.elapsed().as_millis();
                            image_message = Some(json!({"role":"user","content":images}));
                            json!({"timestamps_us":[250_000,750_000,1_500_000]})
                        }
                        _ => {
                            invalid_calls += 1;
                            json!({"error":"invalidTool"})
                        }
                    };
                    messages
                        .push(json!({"role":"tool","tool_call_id":id,"content":data.to_string()}));
                    tool_calls += 1;
                }
                messages.extend(image_message);
            }
        });
        #[cfg(windows)]
        if std::env::var_os("AMV_AGENT_BENCH_IDLE").is_some() {
            let before = process_cpu_ms(pid).unwrap();
            let idle = Instant::now();
            std::thread::sleep(Duration::from_secs(5));
            let after = process_cpu_ms(pid).unwrap();
            eprintln!(
                "idle_ms={} process_cpu_ms={}",
                idle.elapsed().as_millis(),
                after.saturating_sub(before)
            );
        }
        let rss_before_stop = process_memory(pid);
        drop(server);
        std::thread::sleep(Duration::from_millis(600));
        eprintln!(
            "tool_calls={tool_calls} invalid_calls={invalid_calls} image_ms={image_ms} inference_ms={tokens_ms} rss_bytes={rss_before_stop:?} vram_baseline_mib={baseline:?} vram_during_mib={peak_gpu:?} vram_after_mib={:?}",
            gpu_memory()
        );
        assert!(process_memory(pid).is_none());
        assert!(
            capacity_only
                || (tool_calls >= 2 && final_answer && invalid_calls == 0 && image_ms > 0)
        );
    }
}

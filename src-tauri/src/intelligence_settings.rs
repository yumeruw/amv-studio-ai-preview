use std::{fs, path::Path};

use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum InventoryScope {
    Music,
    Hardware,
    Storage,
}

#[derive(Serialize)]
pub(crate) struct IntelligenceSettings {
    cpu_threads: Option<usize>,
    ram_bytes: Option<u64>,
    gpus: Vec<Gpu>,
    local_librosa: bool,
    local_music_bytes: Option<u64>,
    scene_index_bytes: Option<u64>,
    thumbnail_bytes: Option<u64>,
    proxy_bytes: Option<u64>,
    model_bytes: Option<u64>,
    temporary_bytes: Option<u64>,
}

#[derive(Serialize)]
struct Gpu {
    name: String,
    dedicated_bytes: Option<u64>,
    free_dedicated_bytes: Option<u64>,
    local_budget_remaining_bytes: Option<u64>,
}

pub(crate) fn recommend_agent_cuda() -> bool {
    // The first CUDA pack was measured near 6.4 GiB. Keep headroom for the OS,
    // the editor and short overlap with a semantic search.
    cfg!(windows) && agent_memory_budget(true).is_some_and(|bytes| bytes >= 8 * 1024_u64.pow(3))
}

pub(crate) fn agent_memory_budget(cuda: bool) -> Option<u64> {
    if cuda {
        return inventory()
            .1
            .iter()
            .find(|gpu| gpu.name.to_ascii_lowercase().contains("nvidia"))
            .and_then(|gpu| {
                gpu.free_dedicated_bytes
                    .or(gpu.local_budget_remaining_bytes)
                    .or(gpu.dedicated_bytes)
            });
    }
    available_ram()
}

#[cfg(windows)]
fn windows_memory() -> Option<windows::Win32::System::SystemInformation::MEMORYSTATUSEX> {
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut memory = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    unsafe { GlobalMemoryStatusEx(&mut memory) }
        .ok()
        .map(|_| memory)
}

#[cfg(windows)]
pub(crate) fn available_ram() -> Option<u64> {
    windows_memory().map(|memory| memory.ullAvailPhys)
}

#[cfg(target_os = "linux")]
fn proc_memory(field: &str) -> Option<u64> {
    let text = fs::read_to_string("/proc/meminfo").ok()?;
    text.lines()
        .find_map(|line| line.strip_prefix(field))?
        .split_whitespace()
        .next()?
        .parse::<u64>()
        .ok()?
        .checked_mul(1024)
}

#[cfg(target_os = "linux")]
pub(crate) fn available_ram() -> Option<u64> {
    proc_memory("MemAvailable:")
}

#[cfg(not(any(windows, target_os = "linux")))]
pub(crate) fn available_ram() -> Option<u64> {
    None
}

#[tauri::command]
pub(crate) async fn read_intelligence_settings(
    app: tauri::AppHandle,
    scope: Option<InventoryScope>,
) -> Result<IntelligenceSettings, String> {
    let data = crate::test_paths::dir(&app, "local-data")?;
    let cache = crate::test_paths::dir(&app, "cache")?;
    tauri::async_runtime::spawn_blocking(move || {
        let music = data.join("music-python");
        let python = music.join("venv").join(if cfg!(windows) {
            "Scripts/python.exe"
        } else {
            "bin/python"
        });
        let read_hardware = matches!(scope, None | Some(InventoryScope::Hardware));
        let read_storage = matches!(scope, None | Some(InventoryScope::Storage));
        let read_music = matches!(scope, None | Some(InventoryScope::Music));
        let (ram_bytes, gpus) = if read_hardware {
            inventory()
        } else {
            (None, vec![])
        };
        IntelligenceSettings {
            cpu_threads: read_hardware
                .then(|| std::thread::available_parallelism().ok().map(|n| n.get()))
                .flatten(),
            ram_bytes,
            gpus,
            local_librosa: read_music && python.is_file(),
            local_music_bytes: read_storage
                .then(|| {
                    sum_folders([
                        music,
                        cache.join("music-analysis-v1"),
                        cache.join("audio-waveforms"),
                    ])
                })
                .flatten(),
            scene_index_bytes: read_storage
                .then(|| {
                    sum_folders([
                        data.join("scene-library"),
                        data.join("semantic-index"),
                        cache.join("shot-analysis"),
                    ])
                })
                .flatten(),
            thumbnail_bytes: read_storage
                .then(|| stored_bytes(&cache.join("media-thumbnails")))
                .flatten(),
            proxy_bytes: read_storage
                .then(|| stored_bytes(&cache.join("validated-video-proxies")))
                .flatten(),
            model_bytes: read_storage
                .then(|| {
                    sum_folders(
                        [
                            "ai-torch-cpu",
                            "ai-torch-cu128",
                            "transnetv2",
                            "semantic-siglip2",
                            "visual-python",
                            "wd-runtime",
                            "wd-tagger-vit",
                            "wd-tagger-eva02",
                            "local-agent",
                        ]
                        .map(|name| data.join(name)),
                    )
                })
                .flatten(),
            temporary_bytes: read_storage
                .then(|| temporary_bytes(&cache, &data))
                .flatten(),
        }
    })
    .await
    .map_err(|e| e.to_string())
}

fn sum_folders(paths: impl IntoIterator<Item = std::path::PathBuf>) -> Option<u64> {
    paths
        .into_iter()
        .try_fold(0u64, |sum, path| sum.checked_add(stored_bytes(&path)?))
}

fn temporary_bytes(cache: &Path, data: &Path) -> Option<u64> {
    let mut paths = std::collections::BTreeSet::from([
        data.join("pack-downloads"),
        data.join("python-downloads"),
    ]);
    for root in [cache, data] {
        let entries = match fs::read_dir(root) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return None,
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            if entry.file_type().is_ok_and(|kind| kind.is_dir())
                && [".amv-semantic-", ".amv-export-"].iter().any(|prefix| {
                    name.to_str()
                        .and_then(|name| name.strip_prefix(prefix))
                        .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
                })
            {
                paths.insert(entry.path());
            }
        }
    }
    sum_folders(paths)
}

fn stored_bytes(root: &Path) -> Option<u64> {
    let mut pending = vec![root.to_path_buf()];
    let mut bytes = 0u64;
    let mut visited = 0;
    while let Some(dir) = pending.pop() {
        let directory_type = match fs::symlink_metadata(&dir) {
            Ok(metadata) => metadata.file_type(),
            Err(error) if dir == root && error.kind() == std::io::ErrorKind::NotFound => {
                return Some(0);
            }
            Err(_) => return None,
        };
        if !directory_type.is_dir() {
            return None;
        }
        for entry in fs::read_dir(dir).ok()? {
            visited += 1;
            if visited > 120_000 {
                return None;
            }
            let entry = entry.ok()?;
            let kind = entry.file_type().ok()?;
            if kind.is_dir() {
                pending.push(entry.path());
            } else if kind.is_file() {
                bytes = bytes.checked_add(entry.metadata().ok()?.len())?;
            }
        }
    }
    Some(bytes)
}

#[cfg(windows)]
fn inventory() -> (Option<u64>, Vec<Gpu>) {
    use windows::{
        Win32::Graphics::Dxgi::{
            CreateDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE, DXGI_MEMORY_SEGMENT_GROUP_LOCAL,
            DXGI_QUERY_VIDEO_MEMORY_INFO, IDXGIAdapter3, IDXGIFactory1,
        },
        core::Interface,
    };
    let ram = windows_memory().map(|memory| memory.ullTotalPhys);
    // DXGI initializes and owns the factory and adapter COM references.
    let gpus = unsafe { CreateDXGIFactory1::<IDXGIFactory1>() }.map_or_else(
        |_| vec![],
        |factory| {
            (0..32)
                .map_while(|id| unsafe { factory.EnumAdapters1(id) }.ok())
                .filter_map(|adapter| {
                    let descriptor = unsafe { adapter.GetDesc1() }.ok()?;
                    if descriptor.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0 {
                        return None;
                    }
                    let local_budget_remaining_bytes =
                        adapter.cast::<IDXGIAdapter3>().ok().and_then(|adapter| {
                            let mut info = DXGI_QUERY_VIDEO_MEMORY_INFO::default();
                            // Node 0 belongs to this adapter. DXGI reports the process budget, which can change.
                            unsafe {
                                adapter.QueryVideoMemoryInfo(
                                    0,
                                    DXGI_MEMORY_SEGMENT_GROUP_LOCAL,
                                    &mut info,
                                )
                            }
                            .ok()
                            .map(|_| info.Budget.saturating_sub(info.CurrentUsage))
                        });
                    Some(Gpu {
                        name: String::from_utf16_lossy(&descriptor.Description)
                            .trim_end_matches('\0')
                            .to_owned(),
                        dedicated_bytes: (descriptor.DedicatedVideoMemory > 0)
                            .then_some(descriptor.DedicatedVideoMemory as u64),
                        free_dedicated_bytes: None,
                        local_budget_remaining_bytes,
                    })
                })
                .collect()
        },
    );
    (ram, gpus)
}

#[cfg(target_os = "linux")]
fn inventory() -> (Option<u64>, Vec<Gpu>) {
    let ram = proc_memory("MemTotal:");
    let mut gpus = Vec::new();
    let cards = fs::read_dir("/sys/class/drm")
        .into_iter()
        .flatten()
        .flatten();
    for card in cards.take(256) {
        let name = card.file_name();
        let Some(index) = name.to_str().and_then(|name| name.strip_prefix("card")) else {
            continue;
        };
        if index.parse::<u32>().is_err() {
            continue;
        }
        let device = card.path().join("device");
        let Ok(vendor) = fs::read_to_string(device.join("vendor")) else {
            continue;
        };
        let vendor = match vendor.trim() {
            "0x10de" => "NVIDIA",
            "0x1002" => "AMD",
            "0x8086" => "Intel",
            _ => "GPU",
        };
        let id = fs::read_to_string(device.join("device")).unwrap_or_default();
        let dedicated_bytes = fs::read_to_string(device.join("mem_info_vram_total"))
            .ok()
            .and_then(|value| value.trim().parse().ok())
            .filter(|value| *value > 0);
        let free_dedicated_bytes = dedicated_bytes
            .zip(
                fs::read_to_string(device.join("mem_info_vram_used"))
                    .ok()
                    .and_then(|value| value.trim().parse().ok()),
            )
            .map(|(total, used): (u64, u64)| total.saturating_sub(used));
        gpus.push(Gpu {
            name: format!("{vendor} {} · card{index}", id.trim()),
            dedicated_bytes,
            free_dedicated_bytes,
            local_budget_remaining_bytes: None,
        });
    }
    (ram, gpus)
}

#[cfg(not(any(windows, target_os = "linux")))]
fn inventory() -> (Option<u64>, Vec<Gpu>) {
    (None, vec![])
}

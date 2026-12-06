<p align="center"><img src="src/assets/branding/amv-studio-logo.png" alt="AMV Studio AI" width="228"></p>

# AMV Studio AI

<p>
  <a href="https://github.com/yumeruw/amv-studio-ai-preview/releases/tag/v0.2.2-alpha.1"><img alt="Release v0.2.2-alpha.1" src="https://img.shields.io/badge/release-v0.2.2--alpha.1-orange"></a>
  <img alt="Windows and Linux" src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux-536878">
  <img alt="Tauri 2" src="https://img.shields.io/badge/desktop-Tauri%202-24C8DB">
  <img alt="React and TypeScript" src="https://img.shields.io/badge/interface-React%20%2B%20TypeScript-3178C6">
  <img alt="Rust engine" src="https://img.shields.io/badge/engine-Rust-B7410E">
  <img alt="Local AI" src="https://img.shields.io/badge/AI-local%20models-6B4EFF">
</p>

[Français](README.fr.md) · [Installation](docs/INSTALLATION.md) · [Architecture](docs/PROJECT_OVERVIEW.md) · [Confidentialité](docs/PRIVACY.md)

AMV Studio AI is a desktop editor for anime music videos. It brings a multitrack timeline, shot analysis and an optional local editing agent into one workflow. The project grew from a love of AMVs: the aim is to make the repetitive work of finding and organising shots easier while leaving creative decisions and the final cut in the editor’s hands.

Editing, media analysis and model inference run on your computer. Some optional components need an internet connection to install or update. The application is an experimental alpha; results need review.

<p align="center"><img src="docs/brand/ubuntu-home.webp" alt="Existing AMV Studio AI home screen capture" width="960"></p>

*The published home-screen capture. See the [architecture and demonstration guide](docs/PROJECT_OVERVIEW.md) for how footage, analysis and the local agent meet in an editable timeline.*

## Contents

- [Download v0.2.2-alpha.1](#download-v022-alpha1)
- [What you can do](#what-you-can-do)
- [Analysis and local AI](#analysis-and-local-ai)
- [Architecture and demonstration](docs/PROJECT_OVERVIEW.md)
- [Requirements and installation](#requirements-and-installation)
- [Privacy and security](#privacy-and-security)
- [Known limits and roadmap](#known-limits-and-roadmap)
- [Technology, credits and support](#technology-credits-and-support)

## Download v0.2.2-alpha.1

| System | Installers |
| --- | --- |
| Windows x64 | [EXE](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/amv-studio-ai_0.2.2_x64-setup.exe) · [MSI](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/amv-studio-ai_0.2.2_x64_en-US.msi) |
| Ubuntu 24.04 x64 | [DEB](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/amv-studio-ai_0.2.2_amd64.deb) · [AppImage](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/amv-studio-ai_0.2.2_amd64.AppImage) |

[Release notes](CHANGELOG.md#022-alpha1) · [SHA-256 checksums](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/SHA256SUMS.txt) · [Third-party notices and source materials](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/THIRD-PARTY-NOTICES.zip)

**Windows security note.** Older Microsoft Defender definitions flagged the Windows executable. The detection was not reproduced after the definitions were updated. A false positive is likely, but Microsoft has not officially confirmed that conclusion. The Windows installers have no Authenticode signature, so Windows may show an unknown publisher warning. Tauri separately verifies the cryptographic signature and version of automatic updates; that is not an Authenticode signature on the installer. [Read the installation guide](docs/INSTALLATION.md).

## What you can do

### Edit on a multitrack timeline

Create or reopen a `.amvproj` project, bring in video, audio and still images, then arrange and trim clips across tracks. Preview the edit, adjust sound, use lighter proxy files for supported workflows and export a local MP4 through FFmpeg. Software encoding runs on the CPU; supported hardware encoders can be used when the local FFmpeg build and hardware provide them.

### Build a first cut in AI Studio

AI Studio combines a music guide, selected footage and direction for individual passages into an editable montage proposal. Review the result before transferring it to Montage. It can reuse compatible indexes already in the persistent library rather than analysing the same source again.

The optional local agent can propose a complete cut or targeted changes, inspect selected frames and prepare edits for review. Its tools are constrained by the editor and the active media permissions. Changes remain proposals until applied; review shot choices, timing and transitions yourself.

### Review footage separately from projects

Shot review (Dérushage) can open from the home screen without a project. An authorised analysis batch can continue while you move between workspaces. The persistent library keeps compatible cut indexes, visual measurements, tags and semantic search data for reuse across projects and restarts. Selecting a catalogue item does not itself grant permission to read the media; the app asks when an action needs access.

## Analysis and local AI

| Component | What it contributes | Availability |
| --- | --- | --- |
| FFmpeg `scdet` | Scene-change based cut detection | Included with compatible FFmpeg tools |
| AMV Tools classic | Visual cut detection and Search+ measurements, built on OpenCV | Optional visual analysis pack |
| TransNetV2 hybrid | Adds the TransNetV2 model to the visual cut detector | Optional official weights download; verified and converted locally; CPU or supported NVIDIA CUDA |
| Search+ | Visual measurements that help filter and compare shots | OpenCV pack; not a generative model |
| SigLIP 2 NaFlex | Semantic search for footage from a text description | Optional model and runtime download; local inference |
| WD Tagger | Adds visual labels using ViT v3 or EVA02 Large v3 | Optional model download and local inference |
| Music analysis | Built-in Rust analysis estimates beats and energy; optional Librosa adds analysis methods | Local; Librosa is installed separately |
| Beat This! | Experimental beat tracking | Separate local setup; the public pack is not yet qualified |
| Qwen3.5 9B + llama.cpp | Optional multimodal editing agent that can inspect selected frames | Downloaded for local CPU or supported CUDA use; model and projector are about 6.24 GiB before runtime overhead |

Model installation downloads weights from their upstream providers when you request an optional component. The application does not need a cloud AI service for editing or inference. CUDA support depends on the specific runtime, driver, GPU and available memory; one CUDA component does not imply that another can use the same setup.

## Requirements and installation

The released installers target **Windows x64** and **Ubuntu 24.04 x64**. There is no confirmed RAM or VRAM minimum for every workload. Manual editing and software export can run on a CPU once compatible FFmpeg and FFprobe are available. Large models and high-resolution footage need more memory; GPU acceleration is optional and configuration-dependent.

**Graphical install:** run the EXE or MSI on Windows. The installer supports WebView2 setup. On Ubuntu, open the DEB with a package manager that resolves dependencies, or install the AppImage’s system libraries and allow the file to run. The DEB is the simpler Linux route for dependency setup.

**Windows terminal (PowerShell):** this downloads the official EXE, checks its SHA-256 against the release checksum file and launches it.

```powershell
$release = 'https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1'
$asset = 'amv-studio-ai_0.2.2_x64-setup.exe'
Invoke-WebRequest "$release/$asset" -OutFile $asset
Invoke-WebRequest "$release/SHA256SUMS.txt" -OutFile 'SHA256SUMS.txt'
$row = Get-Content -LiteralPath 'SHA256SUMS.txt' | Where-Object { $_ -match ('^[a-f0-9]{64}\s+\*?' + [regex]::Escape($asset) + '$') }
if (-not $row -or (Get-FileHash $asset -Algorithm SHA256).Hash -ne $row.Substring(0, 64)) { throw 'SHA-256 mismatch' }
Start-Process (Join-Path (Get-Location) $asset)
```

**Ubuntu terminal:** this verifies the DEB before handing it to APT.

```bash
set -e
release=https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1
asset=amv-studio-ai_0.2.2_amd64.deb
curl -fLO "$release/$asset"
curl -fLo SHA256SUMS.txt "$release/SHA256SUMS.txt"
tr -d '\r' < SHA256SUMS.txt | awk -v file="$asset" '$2 == file || $2 == "*" file { print; found=1 } END { if (!found) exit 1 }' > AMV-SHA256SUM.txt
sha256sum --check AMV-SHA256SUM.txt
sudo apt install "./$asset"
```

For AppImage steps, optional modules, troubleshooting or compiling from source, see the bilingual [installation guide](docs/INSTALLATION.md). It documents exact prerequisites and commands. The main technologies are Tauri 2, React, TypeScript, Rust, FFmpeg and optional Python workers; [the architecture overview](docs/PROJECT_OVERVIEW.md) describes their roles and includes measured development runs with their limits.

## Privacy and security

Projects store media references; the original videos and music stay where you keep them. Analyses, indexes, previews, proxies, recovery copies and optional models are stored locally. The agent runs as a local process and receives selected frames from sources authorised for the current session. A local process can still read files with the permissions of your signed-in account.

Optional setup downloads contact upstream services such as GitHub, Hugging Face and Python package indexes. Update checks contact GitHub. These connections carry ordinary request and download metadata. See [Privacy and local data](docs/PRIVACY.md) for details and [Security reporting](SECURITY.md) for known restrictions and residual risks. Read [third-party notices](THIRD_PARTY_NOTICES.md) before redistribution.

## Known limits and roadmap

This is alpha software. Automatic cut detection can miss brief actions; semantic tags and agent suggestions can be wrong; music analysis and transitions need listening and visual review. Playback depends on operating-system codecs. Hardware acceleration varies with the drivers and builds installed on the machine. Linux packages target Ubuntu 24.04; other distributions may need additional libraries. Windows network shares are currently unsupported. See the [security notes](SECURITY.md) for platform-specific path caveats and the open Linux GLib advisory.

The current roadmap is to broaden qualification across Windows and Linux hardware and media setups, improve continuity and character-consistency evaluation, and make individual-shot review and replacement more precise. It is a direction, not a delivery promise.

**Recorded performance examples.** In two Windows development runs on a GeForce RTX 4070 Ti SUPER, Qwen3.5 9B CUDA reviewed and replaced a shot in 29.4 seconds (four agent tool calls). A 19-shot proposal took 40.6 seconds; a later revision of one passage took 26.6 seconds. Peak total VRAM was 8,741 MiB in the first run and 10,730 MiB in the second. Both used *Sintel* excerpts. These are individual examples, not minimum requirements or general performance guarantees. [Measurement context](docs/PROJECT_OVERVIEW.md#recorded-measurements).

## Technology, credits and support

AMV Studio AI was created by Yumeruw as a project for making AMVs. The desktop shell is Tauri 2; React and TypeScript provide the interface, and Rust handles project operations, permissions, media tools and worker processes. FFmpeg powers media probing and rendering. Optional Python components provide visual, semantic and music analysis. See [project architecture](docs/PROJECT_OVERVIEW.md) and [third-party notices](THIRD_PARTY_NOTICES.md).

The source-available project license permits editing and monetising your videos; commercial redistribution of the software requires permission. AMV Tools components retain their MIT license. The project license does not grant rights to anime footage, music, model weights or project marks. See [LICENSE](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md).

Report reproducible bugs in the [public issue tracker](https://github.com/yumeruw/amv-studio-ai-preview/issues). For security issues, use the private process in [SECURITY.md](SECURITY.md), not a public issue. Please remove private paths, credentials and personal media from any report.

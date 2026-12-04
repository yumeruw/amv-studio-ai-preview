<p align="center"><img src="src/assets/branding/amv-studio-logo.png" alt="AMV Studio AI" width="228"></p>

![Purple timeline and audio waveform](docs/brand/banner.svg)

# AMV Studio AI

[Lire en français](README.fr.md)

![Experimental alpha](https://img.shields.io/badge/Experimental-alpha-8b5cf6) ![Desktop targets](https://img.shields.io/badge/Desktop-Windows%20%7C%20Linux-311847) ![Inference](https://img.shields.io/badge/Inference-local-311847)

Plan an anime music video with a local AI editing agent, review the proposal in a multitrack editor, and finish the edit yourself. AMV Studio AI works with the footage and music you bring to the project.

## Downloads

[![EXE](https://img.shields.io/badge/Windows-x64%20EXE-6d3db7)](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.0-alpha.1/amv-studio-ai_0.2.0_x64-setup.exe) [![MSI](https://img.shields.io/badge/Windows-x64%20MSI-6d3db7)](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.0-alpha.1/amv-studio-ai_0.2.0_x64_en-US.msi) [![DEB](https://img.shields.io/badge/Linux-x64%20DEB-311847)](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.0-alpha.1/amv-studio-ai_0.2.0_amd64.deb) [![AppImage](https://img.shields.io/badge/Linux-x64%20AppImage-311847)](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.0-alpha.1/amv-studio-ai_0.2.0_amd64.AppImage)

Windows installers are unsigned. The Linux packages target Ubuntu 24.04 x64.

[Alpha release notes](https://github.com/yumeruw/amv-studio-ai-preview/releases/tag/v0.2.0-alpha.1) · [SHA-256 checksums](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.0-alpha.1/SHA256SUMS.txt) · [Third-party notices and sources](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.0-alpha.1/THIRD-PARTY-NOTICES.zip)

## About the project

AMV Studio AI combines a manual editor and an AI Studio that share the same project and timeline. Image, music and language models work together on the same edit. Analysis and inference run locally. Optional module installations contact their download providers. [Privacy and local data](docs/PRIVACY.md)

## Local editing agent

Give the agent a brief and choose its source footage. It can search indexed shots, set a creative direction for sections of a song, draft a montage and propose targeted revisions through the editor’s tools. Review the shots, timing and transitions before applying a draft. You can keep shots locked, undo applied changes and save creative preferences in the project.

## Features

- Multitrack editing with trims, splits, audio controls, proxies and project recovery.
- Shot detection, indexed footage, text search and visual tags through supported optional modules.
- Musical structure and energy analysis, automatic montage and targeted shot replacement.
- Preview and MP4 export with software encoding or supported hardware encoders.
- Model and runtime management in Settings for modules with an installer.

## In 0.2.0-alpha.1

First-run setup helps install or repair missing tools and shows progress. Shot Detection reuses cached indexes and thumbnails, preserves completed work on interruption, and restores Search+ color accuracy. AI Studio adds a graduated music timeline. The local agent can link to indexed shots, use existing music and video analyses, and compare before-and-after previews before you approve an edit. [Changelog](CHANGELOG.md)

## App visuals

![AMV Studio AI home screen on Ubuntu, with no recent projects](docs/brand/ubuntu-home.webp)

Home screen of the alpha running on Ubuntu 24.04 with a fresh profile.

## AI engines

| Engine | Role |
| --- | --- |
| FFmpeg, TransNetV2 and Search+ | Detect cuts and measure visual signals such as motion and intensity. Hybrid TransNetV2 is available in development builds prepared with a verified compatible checkpoint. |
| SigLIP 2 and WD Tagger | Rank indexed shots against a written description and add visual tags. |
| Built-in music analysis and Librosa | Identify beats and estimate energy so the Studio can time edits to the music. Beat This! is available for evaluation with a compatible local setup. |
| Qwen and llama.cpp | Interpret the brief, review selected frames and propose actions through the Studio’s editing tools. |

## Installation

1. On Windows x64, open the `.exe` setup or the `.msi` package. The installer handles WebView2. For the public alpha linked above, install FFmpeg and FFprobe separately. The next candidate offers FFmpeg on the welcome screen and in **Settings → General**. [Windows setup](docs/INSTALLATION.md#windows-desktop-installation)
2. On Ubuntu 24.04 x64, open the `.deb` with a package installer that resolves dependencies, or install the dependencies and mark the AppImage as executable in your file manager. [Linux setup](docs/INSTALLATION.md#linux-desktop-installation)
3. In the candidate, **Open the editor** opens a draft shared by Montage, Shot review, and AI Studio. Install Librosa from AI Studio or **Settings → Music**. Manual editing and built-in music analysis can run offline once the media tools are installed. [First launch](docs/INSTALLATION.md#premier-démarrage--first-launch)

The installation guide covers terminal downloads from GitHub releases, optional modules, source builds, and bug reports. [Installation guide](docs/INSTALLATION.md)
3. Open AMV Studio AI, create a project, and import footage and a track you have permission to use. Install optional models from Settings where available. Manual editing and export work without downloading an AI model.

## Hardware

The base editor has a CPU path. Large projects and AI modules need more memory and storage. The Qwen model and vision projector alone are about 6.24 GiB. Acceleration depends on the selected encoder or model, the driver and available GPU memory. [System requirements](docs/INSTALLATION.md#requirements)

## Architecture

```mermaid
flowchart LR
    A[Authorized footage] --> V[Shot detection and visual index]
    B[Music] --> M[Beats and energy]
    V --> D[AI Studio and local agent]
    M --> D
    C[Creative brief] --> D
    D --> R[Editable draft and user review]
    R --> T[React timeline and Rust backend]
    T --> F[Local FFmpeg export]
```

Tauri connects the React editor to Rust for project files, media permissions, exports and runtime management. The agent calls typed tools within the active project. [Project overview](docs/PROJECT_OVERVIEW.md)

## Current limitations

This experimental alpha can miss actions between sampled frames, pick weak transitions or return an incomplete draft. Check continuity, timing and audio before exporting. Qualification varies by operating system, driver and optional runtime. TransNetV2 weights and the Beat This! runtime are distributed separately only when available under verified terms.

## Roadmap

- Qualify more Windows and Linux media and hardware configurations.
- Evaluate continuity and character consistency on annotated editing sequences.
- Improve draft review and the accuracy of targeted replacements.

## License and credits

Created by Yumeruw. The original code uses a source-available proprietary license. Editing and monetizing your own videos is permitted under the license. Resale and commercial redistribution of the software require permission. [License](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)

AMV Tools contributed MIT-licensed components used for shot and music analysis. The full notice is included, along with credits for the other engines and dependencies. [AMV Tools](https://github.com/leandro-dbb/AMV-Tools) · [Included MIT notice](docs/AMV_TOOLS_LICENSE.txt)

[Project feedback](CONTRIBUTING.md) · [Security reporting](SECURITY.md)

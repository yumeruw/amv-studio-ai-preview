<p align="center"><img src="src/assets/branding/amv-studio-logo.png" alt="AMV Studio AI" width="228"></p>

![Purple timeline and audio waveform](docs/brand/banner.svg)

# AMV Studio AI

[Lire en français](README.fr.md)

![Experimental alpha](https://img.shields.io/badge/Experimental-alpha-8b5cf6) ![Desktop targets](https://img.shields.io/badge/Desktop-Windows%20%7C%20Linux-311847) ![Inference](https://img.shields.io/badge/Inference-local-311847)

Plan an anime music video with a local AI editing agent, review the proposal in a multitrack editor, and finish the edit yourself. AMV Studio AI works with the footage and music you bring to the project.

## Downloads

The first public alpha is in preparation. This section will link to the verified Windows and Linux packages when they are available.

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

## App visuals

![AMV Studio AI home screen on Ubuntu, with no recent projects](docs/brand/ubuntu-home.webp)

Home screen of the alpha running on Ubuntu 24.04 with a fresh profile.

## AI engines

| Engine | Role |
| --- | --- |
| FFmpeg, TransNetV2 and Search+ | Detect cuts and measure visual signals such as motion and intensity. Hybrid TransNetV2 requires a separately verified compatible checkpoint. |
| SigLIP 2 and WD Tagger | Rank indexed shots against a written description and add visual tags. |
| Built-in music analysis and Librosa | Identify beats and estimate energy so the Studio can time edits to the music. Beat This! is available for evaluation with a compatible local setup. |
| Qwen and llama.cpp | Interpret the brief, review selected frames and propose actions through the Studio’s editing tools. |

## Installation

1. On Windows x64, open the `.exe` setup or use the `.msi` package. If the installer requests WebView2, install the Microsoft WebView2 Runtime. Install FFmpeg and FFprobe 6.0 or later separately. [Windows setup](docs/INSTALLATION.md#windows-desktop-installation)
2. On Ubuntu 24.04 x64, open the `.deb` with a package installer that resolves dependencies, or install the dependencies and mark the AppImage as executable in your file manager. [Linux setup](docs/INSTALLATION.md#linux-desktop-installation)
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

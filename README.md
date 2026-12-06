<p align="center"><img src="src/assets/branding/amv-studio-logo.png" alt="AMV Studio AI" width="228"></p>

# AMV Studio AI

[Lire en français](README.fr.md)

Edit an anime music video from footage and music you have permission to use. AMV Studio AI runs on Windows and Linux. Editing, media analysis and AI inference run on your computer.

## Download v0.2.1-alpha.1

| System | Installers |
| --- | --- |
| Windows x64 | [EXE](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.1-alpha.1/amv-studio-ai_0.2.1_x64-setup.exe) · [MSI](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.1-alpha.1/amv-studio-ai_0.2.1_x64_en-US.msi) |
| Ubuntu 24.04 x64 | [DEB](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.1-alpha.1/amv-studio-ai_0.2.1_amd64.deb) · [AppImage](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.1-alpha.1/amv-studio-ai_0.2.1_amd64.AppImage) |

[Release notes](CHANGELOG.md#021-alpha1) · [SHA-256 checksums](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.1-alpha.1/SHA256SUMS.txt) · [Third-party notices and source materials](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.1-alpha.1/THIRD-PARTY-NOTICES.zip)

The Windows installers have no Authenticode signature, so Windows may show an unknown publisher warning. Tauri separately verifies the cryptographic signature of each update and checks that it matches the announced version. [Installation and updates](docs/INSTALLATION.md)

Distribution of v0.2.2-alpha.1 is temporarily suspended while we investigate a Windows Defender detection that may be a false positive.

## Editing in the available release

- **Montage.** Open the editor to start a draft, or open an existing project. Import video, audio and still images, then edit on a multitrack timeline. Split, trim, adjust audio, use proxies and export to MP4 with FFmpeg. Software encoding works on a CPU. Hardware encoding depends on the system.
- **AI Studio.** Analyse the song, choose footage from the shot library, set the direction for each section and review the proposed montage before transferring it to the timeline. The optional local agent can propose a montage or targeted edits. Review the shots, timing and transitions before applying its proposals.
- **Shot review.** Open it from the editor. Its persistent library retains compatible analyses across projects and restarts. Access to source media is subject to authorisation.

## Shot detection and analysis

| Tool | Purpose |
| --- | --- |
| FFmpeg `scdet` | Detects scene changes with the standard media tools. |
| AMV Tools classic | Detects cuts using the optional visual module and OpenCV. |
| Search+, SigLIP 2 and WD Tagger | Search+ measures visual characteristics. SigLIP 2 finds shots from a description and WD Tagger adds visual tags. The two models are optional. |
| Built-in music analysis and Librosa | Analyse beats and energy locally. Librosa is optional. Beat This! is experimental and requires a compatible local setup. |
| Qwen3.5 and llama.cpp | Power the optional local editing agent and its review of selected frames. The model and vision projector together require about 6.24 GiB before the runtime. |

## Changes prepared for the next release

- Montage requires a project file. Shot review opens independently from the home screen, and authorised analysis continues while you navigate or close a project.
- AI Studio lists sources from the persistent library without reanalysis and asks for access when it needs the footage. Compatible visual results are kept when analysis options change, and an incomplete replacement preserves the previous cache.
- The hybrid detector offers an optional download of the official TransNetV2 checkpoint. The app verifies and converts it locally for compatible CPU or NVIDIA CUDA setups. The local agent can also start before the first update check. [Full notes](CHANGELOG.md#022-alpha1)

## Installation and updates

1. On Windows x64, run the EXE or MSI. The installer handles WebView2. AMV Studio AI can reuse compatible FFmpeg and FFprobe tools or offer to install them.
2. On Ubuntu 24.04 x64, install the DEB through a package manager that resolves dependencies, or install the required system libraries and make the AppImage executable.
3. At first launch, `Essential editing` checks the media tools. You can install or repair optional modules later from Settings. Manual editing and software export work offline once the media tools are installed.

In **Settings → Updates**, enable the check at startup or check manually. Read the notes and choose when to install. Windows keeps the installed format. The app verifies a DEB before saving it for installation with the system package manager. [Step-by-step guide](docs/INSTALLATION.md)

## Technology and limitations

Tauri connects the React and TypeScript interface to Rust. Rust manages projects, media permissions, FFmpeg and the local analysis and inference processes. Python modules add music and image analysis. The interface is available in English and French. [Architecture](docs/PROJECT_OVERVIEW.md) · [Privacy and local data](docs/PRIVACY.md)

This is an experimental alpha. Shot and AI analysis can miss short actions or propose weak transitions. Check continuity, timing and sound before export. GPU support depends on the driver, runtime and available memory. Ubuntu 24.04 is the Linux packaging target. Desktop integration and GPU acceleration vary across distributions.

The roadmap covers more Windows and Linux hardware and media configurations, better evaluation of continuity and character consistency, and more precise review and replacement of individual shots.

## License and credits

Created by Yumeruw. The source-available license permits editing and monetising your videos. Commercial redistribution of the software requires permission. AMV Tools components retain their MIT license. [Project license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Feedback](CONTRIBUTING.md) · [Security reporting](SECURITY.md)

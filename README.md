<p align="center"><img src="src/assets/branding/amv-studio-logo.png" alt="AMV Studio AI" width="228"></p>

![Purple timeline and audio waveform](docs/brand/banner.svg)

# AMV Studio AI

[Lire en français](README.fr.md)

![Experimental alpha](https://img.shields.io/badge/Experimental-alpha-8b5cf6) ![Desktop targets](https://img.shields.io/badge/Desktop-Windows%20%7C%20Linux-311847) ![Inference](https://img.shields.io/badge/Inference-local-311847)

AMV Studio AI is a desktop editor for anime music videos on Windows and Linux. Bring your own footage and music, edit by hand or generate a first cut in AI Studio, then refine it on the same timeline. Analysis runs on your computer. Installing optional modules may require a download. [Privacy and local data](docs/PRIVACY.md)

## Downloads

[![EXE](https://img.shields.io/badge/Windows-x64%20EXE-6d3db7)](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.1.0-alpha.1/amv-studio-ai_0.1.0_x64-setup.exe) [![MSI](https://img.shields.io/badge/Windows-x64%20MSI-6d3db7)](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.1.0-alpha.1/amv-studio-ai_0.1.0_x64_en-US.msi) [![DEB](https://img.shields.io/badge/Linux-x64%20DEB-311847)](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.1.0-alpha.1/amv-studio-ai_0.1.0_amd64.deb) [![AppImage](https://img.shields.io/badge/Linux-x64%20AppImage-311847)](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.1.0-alpha.1/amv-studio-ai_0.1.0_amd64.AppImage)

Windows installers are unsigned. The Linux packages target Ubuntu 24.04 x64.

[Alpha release notes](https://github.com/yumeruw/amv-studio-ai-preview/releases/tag/v0.1.0-alpha.1) · [SHA-256 checksums](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.1.0-alpha.1/SHA256SUMS.txt) · [Third-party notices and sources](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.1.0-alpha.1/THIRD-PARTY-NOTICES.zip)

## The workspaces

- **Montage** brings together the media library, preview monitor and multitrack timeline. Trim and move clips, adjust their audio and preview the result.
- **Shot review** detects cuts and keeps an index of shots you can preview or place on the timeline. SigLIP 2 adds search by description. WD Tagger adds visual tags.
- **AI Studio** analyzes the track’s rhythm and energy, then assembles an editable cut from the footage you select and the creative direction you set.
- **Settings** shows whether FFmpeg and optional modules are ready. Install or repair supported components from there.
- **Export** creates an MP4 from the saved project. Software encoding runs on the CPU. Hardware encoding depends on your driver and setup.

![Media library, preview and timeline in Montage](docs/brand/preview-montage.png)

A test clip sits on the first video track. The monitor shows the edit at the current playhead position.

![Preview and thumbnails for three detected shots in Shot review](docs/brand/preview-shots.png)

Shot review found three shots in this test clip. You can step through them and send the selected shot to the timeline.

![Waveform and detected beats in AI Studio](docs/brand/preview-studio.png)

AI Studio shows the waveform and beat markers for a test track analyzed by the built-in engine.

## Make your first AMV

1. From the welcome screen, open an existing project or select **Open the editor** to start a new draft.
2. Import video into the media library, or add files and folders from **Shot review**.
3. In **Shot review**, select the sources, enable **Detect shots** and run the analysis to index the shots. Content analysis and tagging are optional.
4. In **AI Studio**, select a project track or choose an audio file. Let the built-in engine or an installed copy of Librosa analyze it, then review the detected beats and sections.
5. Select the indexed sources under **Videos to use**. Set a creative direction for the whole edit or adjust an individual section.
6. Select **Create edit** to generate a first cut.
7. Review the shots and transitions in AI Studio. Replace a shot or regenerate a section if needed, then refine the edit on the timeline.
8. Save the project. In **Montage**, select **Export**, choose your settings and render the MP4.

You need FFmpeg and FFprobe, footage with an up-to-date shot index, and an analyzed music track. The built-in music engine is enough to get started. Librosa is recommended for more detailed beat analysis. The OpenCV visual pack, SigLIP 2, WD Tagger, the local agent and hardware acceleration are optional.

## Installation

- **Windows x64.** Open the EXE or MSI. The installer can run Microsoft’s Evergreen bootstrapper if WebView2 is missing. On first launch, select **Install FFmpeg** if the app can’t find a compatible pair of tools.
- **Ubuntu 24.04 x64.** Open the DEB with a package manager that resolves dependencies, or install the required system libraries and make the AppImage executable. Linux uses WebKitGTK and GStreamer for the interface and playback. The app can offer assisted FFmpeg setup when PackageKit is available.

Use FFmpeg and FFprobe from the same compatible build, version 6.0 or later. The guide covers manual setup with PowerShell, WinGet and APT and shows how to verify downloads. The app provisions its own Python environment for Librosa and OpenCV. Basic editing and software export work without Python or a model download. [Windows and Linux setup](docs/INSTALLATION.md)

## Alpha status

Automatic editing already produces a first cut. Shot selection, transitions and artistic continuity vary. Review the edit before exporting.

The local chat agent is a separate, early proof of concept. It can search indexed shots and propose edits from a prompt, though it is still unreliable. It may misunderstand or misapply even simple creative instructions. Save the project before opening the agent and review its proposals on the timeline.

Clean Windows installs and native Linux setups still need more testing, including dependency setup, AppImage under FUSE and playback through a physical audio output. CUDA, NVDEC and NVENC still need validation on compatible hardware.

## License and credits

Created by Yumeruw. The original code uses a source-available proprietary license. Editing and monetizing your own videos is permitted under the license. Resale and commercial redistribution of the software require permission. [License](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)

AMV Tools contributed MIT-licensed components used for shot and music analysis. The full notice is included, along with credits for the other engines and dependencies. [AMV Tools](https://github.com/leandro-dbb/AMV-Tools) · [Included MIT notice](docs/AMV_TOOLS_LICENSE.txt)

[Project feedback](CONTRIBUTING.md) · [Security reporting](SECURITY.md)

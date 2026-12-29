<p align="center">
  <a href="README.fr.md"><b>Français</b></a> &nbsp; · &nbsp;
  <a href="docs/FIRST_EDIT.md">Your first AMV</a> &nbsp; · &nbsp;
  <a href="docs/INSTALLATION.md">Installation</a> &nbsp; · &nbsp;
  <a href="https://github.com/yumeruw/amv-studio-ai-preview/releases/tag/v0.2.2-alpha.1">Release 0.2.2-alpha.1</a>
</p>

![AMV Studio AI · Yumeruw](docs/brand/sakura.webp)

**AMV Studio AI** is an anime music video editor for Windows and Linux. Find a shot in an episode, cut it to the beat and export your AMV as an MP4. You can do all of this on your computer without installing an AI model.

<p align="center">
  <a href="https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/amv-studio-ai_0.2.2_x64-setup.exe"><img src="docs/brand/windows.svg" width="238" alt="Download for Windows x64 (EXE)"></a>
  &nbsp;
  <a href="https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/amv-studio-ai_0.2.2_amd64.deb"><img src="docs/brand/ubuntu.svg" width="238" alt="Download for Ubuntu 24.04 x64 (DEB)"></a>
</p>
<p align="center">
  <a href="https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/amv-studio-ai_0.2.2_x64_en-US.msi">Windows MSI</a> &nbsp; · &nbsp;
  <a href="https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/amv-studio-ai_0.2.2_amd64.AppImage">Linux AppImage</a> &nbsp; · &nbsp;
  <a href="https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/SHA256SUMS.txt">SHA-256</a> &nbsp; · &nbsp;
  <a href="CHANGELOG.md#022-alpha1">Release notes</a>
</p>

**Windows** may show an unknown publisher warning. The Windows installers for this alpha don't have an Authenticode signature.

<details>
<summary>About Microsoft Defender and updates</summary>

Older Microsoft Defender definitions flagged the executable. After updating the definitions, we couldn't reproduce the warning. Microsoft hasn't confirmed whether it was a false positive. The app checks the signature and version of updates delivered through Tauri separately. [Installation guide](docs/INSTALLATION.md)

</details>

## Inside the edit · Last Train

A train crosses the bridge. On the snare hit, we cut to the passenger’s eye. Watch how the two shots come together, then try the cut yourself.

[![Last Train demo · download the English video](docs/brand/preview-en.webp)](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/last-train-en.mp4)

[**Download the demo · MP4 · 38 s · 8.8 MB**](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/last-train-en.mp4) &nbsp; · &nbsp; [Try the edit with both sample clips](docs/FIRST_EDIT.md)

The video uses the alpha interface with a staged project. [How we made the demo](docs/PROJECT_OVERVIEW.md#last-train)

## From footage to final cut

**Shot review** turns an episode into a strip of thumbnails. Click a shot to watch it. Open Shot review from a project to add a shot straight to the timeline. The library keeps compatible analyses for your next edit.

![Eight shots from Last Train in Shot review](docs/brand/shots-en.webp)

In **AI Studio**, open the song and pick your footage. Once the app has analysed the music, click **Create edit**. If one shot lands exactly where you want it, lock it before trying a variation. **Add to timeline** places the proposed cut and its soundtrack after the last clip on your timeline.

![The shots lined up under the music in AI Studio](docs/brand/studio-en.webp)

**Montage** lets you trim a cut frame by frame, adjust the sound and layer tracks. Start here if you like to edit by hand. Before you export, check that the music ends where you want the picture to stop.

![The passenger in the preview monitor above the video and audio tracks](docs/brand/edit-en.webp)

## What do I need to install?

Choose **Essential editing** the first time you open the app. You can add tools later under **Settings → Setup**. Once the media tools are installed, you can edit and export offline without a dedicated graphics card.

| I want to… | What I need |
| --- | --- |
| Edit and export an MP4 | A CPU and a compatible build of FFmpeg and FFprobe (6.0 or later). The app can help install them. |
| Find beats and detect cuts | Start with the built-in music analysis and FFmpeg. Librosa, OpenCV and TransNetV2 are optional. |
| Find a shot by describing it | SigLIP 2 runs on a CPU or a supported NVIDIA GPU. WD Tagger can add visual tags. |
| Ask the local agent to revise a cut | Qwen3.5 9B and its vision projector take up about 6.24 GiB on disk before runtime files. The agent runs on CPU or supported NVIDIA hardware on Windows. The Linux package uses CPU. |

There’s no single tested memory minimum for every workflow. Performance depends on your hardware and the models you choose. [Setup and troubleshooting](docs/INSTALLATION.md) · [Measurements from test projects](docs/PROJECT_OVERVIEW.md#recorded-measurements)

## What’s next?

- **In the alpha** — multitrack editing, shot detection, search by description and editable AI proposals. Short actions can slip through, and suggested cuts still need a watch-through.
- **Being tested** — flash and fade detection, project opening times and reuse of previous analyses.
- **Exploring** — following a character across shots and comparing different cuts for the same passage.

Linux packages target Ubuntu 24.04 x64. Windows network shares are currently unsupported. See [known limitations and the Linux GLib advisory](SECURITY.md).

## Help and credits

Playback or export problem? [Report a bug](https://github.com/yumeruw/amv-studio-ai-preview/issues) with your app version, operating system and steps to reproduce it. Remove personal paths and private footage first. For security issues, follow the [private reporting process](SECURITY.md).

**Yumeruw** created AMV Studio AI. Media analysis and the agent run on your computer. Optional downloads and updates use the internet. You can monetise your videos if you have the rights to the media you use. The [licence](LICENSE) covers redistribution of the software.

[Privacy](docs/PRIVACY.md) · [Architecture](docs/PROJECT_OVERVIEW.md) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Release notices and sources](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1/THIRD-PARTY-NOTICES.zip)

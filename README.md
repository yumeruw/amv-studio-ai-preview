<p align="center">
  <a href="README.fr.md"><b>Français</b></a> &nbsp; · &nbsp;
  <a href="#last-train-from-footage-to-mp4">Demo and project</a> &nbsp; · &nbsp;
  <a href="docs/FIRST_EDIT.md">Your first AMV</a> &nbsp; · &nbsp;
  <a href="docs/INSTALLATION.md">Installation</a> &nbsp; · &nbsp;
  <a href="https://github.com/yumeruw/amv-studio-ai-preview/releases/tag/v0.2.3-alpha.1">Release 0.2.3-alpha.1</a>
</p>

![AMV Studio AI · Yumeruw](docs/brand/sakura.webp)

**AMV Studio AI** is a video editor for Windows and Linux. Find a shot in an episode, cut it to the beat and export your AMV as an MP4. Edit by hand or ask AI Studio for a different cut using your footage.

<p align="center">
  <a href="https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.3-alpha.1/amv-studio-ai_0.2.3_x64-setup.exe"><img src="docs/brand/windows.svg" width="238" alt="Download for Windows x64 (EXE)"></a>
  &nbsp;
  <a href="https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.3-alpha.1/amv-studio-ai_0.2.3_amd64.deb"><img src="docs/brand/ubuntu.svg" width="238" alt="Download for Ubuntu 24.04 x64 (DEB)"></a>
</p>
<p align="center">
  <a href="https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.3-alpha.1/amv-studio-ai_0.2.3_x64_en-US.msi">Windows MSI</a> &nbsp; · &nbsp;
  <a href="https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.3-alpha.1/amv-studio-ai_0.2.3_amd64.AppImage">Linux AppImage</a> &nbsp; · &nbsp;
  <a href="https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.3-alpha.1/SHA256SUMS.txt">SHA-256</a> &nbsp; · &nbsp;
  <a href="CHANGELOG.md#023-alpha1">Release notes</a>
</p>

**Windows** may show an unknown publisher warning. The Windows installers for this alpha don't have an Authenticode signature.

<details>
<summary>About Microsoft Defender and updates</summary>

Older Microsoft Defender definitions flagged an earlier build. After updating the definitions, we couldn't reproduce the warning. Microsoft hasn't confirmed whether it was a false positive. The app checks the signature and version of updates delivered through Tauri separately. [Installation guide](docs/INSTALLATION.md)

</details>

## Last Train, from footage to MP4

Watch the train cross the bridge, then look for it in the passenger’s eye. The source reel runs for 24 seconds. The finished edit uses nine.

[![Last Train. Download the 48-second English demo.](docs/brand/preview-en.webp)](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/last-train-en.mp4)

[**Download the video** · MP4 · 48 s](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/last-train-en.mp4) &nbsp; · &nbsp; [**Get the editable project** · ZIP · 10.6 MB](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/Last-Train.zip) &nbsp; · &nbsp; [Follow the guide](docs/FIRST_EDIT.md)

Extract the ZIP, keep all three files together and open `Last-Train.amvproj` from the home screen. You can play and edit the project without installing any AI models.

<details>
<summary>Find a step in the walkthrough</summary>

| In the video | Try it in the app |
| --- | --- |
| 00:04 · Shot review | Analyse `Last-Train.mp4` with **Detect shots**. Click the second thumbnail to see the reflection. |
| 00:13 · AI Studio | In an empty project, choose `Last-Train.wav` and select the video. Set the cut pace in **Art direction**, then click **Create edit**. |
| 00:24 · Selected shot | Lock the shot you want to keep before trying a variation. **Add to timeline** places the edit and its music after the last clip. |
| 00:29 · Montage | Step through the cut from the train to the reflection with `←` and `→`. |
| 00:34 · Export | Save the project and export with AAC audio. The finished clip starts at 00:39 in the video. |

The Studio screens use a sequence prepared for this exercise. The final clip is an export of the project you can download here. [How we made the demo](docs/PROJECT_OVERVIEW.md#last-train)

</details>

### Can you hear the cut?

[Play the three cuts · MP4 · 9 s](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/three-cuts.mp4)

A, B or C? The same three seconds of music play each time. Listen for the snare in the middle. Which cut brings in the reflection right on that hit?

<details>
<summary>Check your answer in slow motion</summary>

**C** lands on the snare at 1.50 seconds, frame 45. In A, the reflection comes in six frames early. In B, you can still see the bridge when the snare hits.

![The green playhead reaches cut A at frame 39, C at 45 and B at 51. Each viewer on the left shows the current shot.](docs/brand/timing.webp)

At 30 frames per second, six frames take a fifth of a second. For a subtler change, [try the cut yourself](docs/FIRST_EDIT.md) two frames earlier. Leave the music where it is.

</details>

## What do I need to install?

Choose **Essential editing** the first time you open the app. You can add tools later under **Settings → Setup**. Once the media tools are installed, you can edit and export offline without a dedicated graphics card.

| I want to… | What I need |
| --- | --- |
| Edit and export an MP4 | A CPU and a compatible build of FFmpeg and FFprobe (6.0 or later). The app can help install them. |
| Find beats and detect cuts | Start with the built-in music analysis and FFmpeg. Librosa, OpenCV and TransNetV2 are optional. |
| Find a shot by describing it | SigLIP 2 runs on a CPU or a supported NVIDIA GPU. WD Tagger can add visual tags. |
| Ask the local agent to revise a cut | Qwen3.5 9B and its vision projector take up about 6.24 GiB on disk before runtime files. The agent runs on CPU or supported NVIDIA hardware on Windows. The Linux package uses CPU. |

There’s no single tested memory minimum for every workflow. Performance depends on your hardware and the models you choose. [Setup and troubleshooting](docs/INSTALLATION.md) · [Measurements from test projects](docs/PROJECT_OVERVIEW.md#recorded-measurements)

## Moving from 0.2.2 to 0.2.3

Save your project. Open **Settings → Updates** and click **Check for updates**. GitHub calls this release **0.2.3-alpha.1**. The app shows **0.2.3**.

To try a cut without touching your own footage, click **Try the demo · 16 s** on the home screen. Move one cut a few frames ahead of the beat and play it back. Click the demo button again for a fresh copy. [Editing guide in French](docs/MONTAGE_PRATIQUE.md)

Open **Settings → Music analysis** and choose **Install Beat This!**. You can then select it in AI Studio.

You can export the timeline as XML or OpenTimelineIO. Choose XML for DaVinci Resolve. In our OTIO import, Resolve linked one slow-motion shot to the wrong file.

We’re also testing flash and fade detection, project opening times and reuse of previous analyses. We’re exploring ways to follow a character across shots and compare cuts for the same passage.

Linux packages target Ubuntu 24.04 x64. Windows network shares are currently unsupported. See [known limitations and the Linux GLib advisory](SECURITY.md).

## Help and credits

Playback or export problem? [Report a bug](https://github.com/yumeruw/amv-studio-ai-preview/issues) with your app version, operating system and steps to reproduce it. Remove personal paths and private footage first. For security issues, follow the [private reporting process](SECURITY.md).

**Yumeruw** created AMV Studio AI. Media analysis and the agent run on your computer. Optional downloads and updates use the internet. You can monetise your videos if you have the rights to the media you use. The [licence](LICENSE) covers redistribution of the software.

[Privacy](docs/PRIVACY.md) · [Architecture](docs/PROJECT_OVERVIEW.md) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Release notices and sources](https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.3-alpha.1/THIRD-PARTY-NOTICES.zip)

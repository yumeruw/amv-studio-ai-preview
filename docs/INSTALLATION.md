# Build and run AMV STUDIO AI

## Windows desktop installation

1. Use the x64 `.exe` setup for an interactive installation or the x64 `.msi` for Windows Installer. If WebView2 is missing, use the Evergreen Runtime offered by Microsoft. [WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/#download)
2. Obtain a Windows build of FFmpeg 6.0 or later with `ffmpeg.exe` and `ffprobe.exe` in its `bin` folder. Extract it to a folder you can keep. [FFmpeg downloads](https://ffmpeg.org/download.html#build-windows)
3. In Windows Search, open **Edit environment variables for your account**. Edit the user **Path** variable, choose **New**, and add the full path of that `bin` folder. Confirm and reopen AMV Studio AI. If the editor was pinned or already open before the change, sign out and sign back in to refresh the environment.

Sous Windows, ouvrez le `.exe` ou le `.msi`. Téléchargez FFmpeg pour Windows et extrayez l’archive. Dans les paramètres Windows, cherchez **Modifier les variables d’environnement pour votre compte**, ouvrez **Path** et ajoutez le chemin du dossier `bin` qui contient `ffmpeg.exe` et `ffprobe.exe`. Relancez AMV Studio AI. Le runtime WebView2 est disponible auprès de Microsoft si l’installateur le demande.

## Linux desktop installation

1. Choose the Ubuntu 24.04 x64 `.deb` to install with a graphical package manager that resolves dependencies. It declares FFmpeg and the system GStreamer plugins used for playback.
2. The AppImage uses the host’s media stack. On Ubuntu 24.04 install `ffmpeg`, `libwebkit2gtk-4.1-0`, `libgtk-3-0t64`, `libayatana-appindicator3-1`, `gstreamer1.0-libav`, `gstreamer1.0-plugins-good`, `ca-certificates`, `curl` and `xdg-utils` through the package manager. FUSE must be available. In your file manager, open **Properties → Permissions**, allow the AppImage to run as a program and open it.

Sous Linux, ouvrez le `.deb` dans votre gestionnaire de paquets pour installer ses dépendances. Pour l’AppImage, installez les bibliothèques nécessaires dans le gestionnaire de paquets, puis autorisez l’exécution dans les propriétés du fichier. Les instructions ciblent Ubuntu 24.04 x64.

## Requirements

| | Windows x64 | Linux x64 |
| --- | --- | --- |
| Status | Native editing and export tested on Windows. Local AI tests include a GeForce RTX 4070 Ti SUPER. | Ubuntu 24.04 is the CI target. Native playback, installable packages, and optional AI configurations still need qualification. |
| Build tools | Node.js 22.12 or later in the 22 line, npm, stable Rust MSVC, Microsoft C++ Build Tools with the Windows SDK, and WebView2 Runtime. | Node.js 22.12 or later in the 22 line, npm, stable Rust, a C/C++ toolchain, GTK3 and WebKitGTK 4.1. |
| Media tools | FFmpeg and FFprobe 6.0 or newer on PATH. | FFmpeg and FFprobe 6.0 or newer on PATH. WebKitGTK playback also needs the applicable GStreamer plugins. |

CPU-only editing and export are supported by the design. Check the actual decoder and encoder on your system. No general RAM or VRAM minimum has been established for all projects and optional modules. ARM, macOS and AMD or Intel AI acceleration have no validated path here.

On Ubuntu 24.04, the source-build and playback dependencies are drawn from the Linux workflow:

```bash
sudo apt-get update
sudo apt-get install --no-install-recommends -y \
  build-essential ca-certificates curl file ffmpeg \
  gstreamer1.0-libav gstreamer1.0-plugins-good gstreamer1.0-tools \
  libayatana-appindicator3-dev libgtk-3-dev libssl-dev libwebkit2gtk-4.1-dev \
  libxdo-dev librsvg2-dev patchelf xdg-utils
```

## From source

In the root of your authorized checkout, run:

```sh
node --version
rustc --version
ffmpeg -version
ffprobe -version
npm ci
node scripts/check-ffmpeg-compat.mjs
npm run build
cargo check --locked --manifest-path src-tauri/Cargo.toml
npm run tauri -- dev
```

On PowerShell, use `npm.cmd` in place of `npm` if script execution policy blocks the npm PowerShell shim. The Tauri dev command starts its configured Vite server on port 1420. Run the application from that command to exercise the native project, media and export APIs.

To build an executable locally without producing installer bundles:

```sh
npm run tauri -- build --no-bundle
```

The standard Cargo target directory places the program at `src-tauri/target/release/amv-studio-ai.exe` on Windows or `src-tauri/target/release/amv-studio-ai` on Linux. Supply FFmpeg and FFprobe separately when building from source.

## Optional analysis and agent modules

| Module | Setup |
| --- | --- |
| Built-in music analysis and basic cut detection | Select the built-in music engine and FFmpeg shot detection. Both use the FFmpeg tools already on PATH. |
| Advanced cut detection and visual analysis | In Settings, install or repair the visual module. The app verifies the environment before enabling it. Hybrid TransNetV2 is a private experiment and requires a separately verified local artifact. |
| SigLIP 2 image understanding | Install SigLIP 2 under Settings → Image understanding. Start in CPU mode. Use Settings → Hardware acceleration to install the CUDA runtime where offered. The CUDA path uses PyTorch 12.8 wheels and requires a compatible NVIDIA driver. |
| Local multimodal agent | In Settings → Local AI agent, choose CPU or the Windows NVIDIA CUDA option, confirm the download, then open the agent in the editor. The pinned Qwen3.5 9B model and vision projector alone are about 6.24 GiB. Keep space for the runtime, temporary extraction and working memory. Windows CPU and CUDA are implemented. The Linux x64 CPU path remains partly qualified. |
| Librosa and Beat This! | Librosa 0.11.0 has a development provisioning script. Settings displays whether the environment is available. The Beat This! control checks an existing verified setup. A redistributable Beat This! runtime is pending. |

For a Windows development checkout with `uv` installed, close the editor and provision Librosa into its normal local data directory:

```powershell
node workers/music/install.mjs (Join-Path $env:LOCALAPPDATA 'com.amvstudio.ai')
```

This script prepares a CPython 3.10.22 environment using the locked wheels and checks the Librosa import. It refuses to overwrite an existing environment. For an isolated development profile, pass its application local-data directory instead. Switch to the built-in engine to continue editing while an optional environment is unavailable.

The agent’s CUDA runtime uses llama.cpp with CUDA 12.4. The PyTorch CUDA runtime is a separate installation. Select CPU when the driver, hardware or free VRAM is insufficient. Run heavy jobs one at a time when memory is tight. The agent starts its inference process for a task and stops it at the end or on cancellation. Analysis workers can stay loaded briefly to process another source. Allow them to finish or cancel before starting a workload that needs the same VRAM. Settings provides removal controls for the installed agent and SigLIP runtimes.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Import, thumbnails or MP4 export fail | Run the FFmpeg compatibility script and check that FFmpeg and FFprobe on PATH belong to the same trusted build. In export settings, try the CPU encoder if the hardware encoder is unavailable. |
| Video opens but preview is blank | Verify the WebView2 or WebKitGTK/GStreamer codec support. Try a supported H.264/AAC MP4 or the editor’s proxy option for a supported source. |
| The development window cannot load | Check the terminal for Vite or Tauri errors and resolve unintended use of port 1420. Check that the WebView runtime and native build prerequisites are installed. |
| A model installation stops | Check free disk space, network access to the upstream host, system certificate configuration, and the installation details in Settings. Use the module’s repair option. Keep the checksum checks enabled. |
| Inference runs out of memory | Stop other GPU jobs, free memory, or select CPU when available. Hardware encoding and GPU inference use separate checks. |

Les commandes de compilation sont les mêmes sous Windows et Linux après installation des prérequis. Sous Windows, utilisez `npm.cmd` si PowerShell bloque `npm.ps1`. Le moteur musical intégré et le montage manuel permettent de commencer sans installer de modèle.

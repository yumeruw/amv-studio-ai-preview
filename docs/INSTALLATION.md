# Installer AMV STUDIO AI · Install AMV STUDIO AI

Ce guide d’installation cible la v0.2.1-alpha.1, actuellement disponible. Les changements préparés pour la prochaine version sont décrits dans les [notes de version](../CHANGELOG.md#022-alpha1).

This installation guide covers v0.2.1-alpha.1, the currently available release. See the [release notes](../CHANGELOG.md#022-alpha1) for changes prepared for the next release.

## Windows desktop installation

**Français.** Sur Windows x64, ouvrez le `-setup.exe` ou le `.msi`. Si WebView2 manque, l’installateur lance le programme Microsoft Evergreen en ligne. Au premier lancement, l’assistant vérifie FFmpeg et FFprobe et peut préparer une copie privée si nécessaire.

**English.** On Windows x64, open the `-setup.exe` or `.msi`. If WebView2 is missing, the installer runs Microsoft’s online Evergreen bootstrapper. On first launch, setup checks FFmpeg and FFprobe and can prepare a private copy if needed.

Les installateurs distribués pour cette préversion n’ont pas de signature Authenticode. Windows peut indiquer que l’éditeur est inconnu. La vérification des mises à jour signées par Tauri est décrite plus bas.

The installers for this preview have no Authenticode signature. Windows may identify the publisher as unknown. Tauri update verification is described below.

[Microsoft WebView2](https://developer.microsoft.com/microsoft-edge/webview2/#download) · [FFmpeg downloads for Windows](https://ffmpeg.org/download.html#build-windows)

### Terminal Windows · Windows terminal

Choisissez `exe` ou `msi`. Pour une autre préversion, utilisez le tag et le nom du fichier de sa page GitHub.

Choose `exe` or `msi`. For another preview, use the tag and filenames listed on its GitHub release page.

```powershell
$release = 'https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.1-alpha.1'
$format = 'exe'
$asset = if ($format -eq 'msi') { 'amv-studio-ai_0.2.1_x64_en-US.msi' } else { 'amv-studio-ai_0.2.1_x64-setup.exe' }
$installer = Join-Path (Get-Location) $asset
Invoke-WebRequest "$release/$asset" -OutFile $installer
Invoke-WebRequest "$release/SHA256SUMS.txt" -OutFile 'SHA256SUMS.txt'
$listing = Get-Content -Raw -LiteralPath 'SHA256SUMS.txt'
$row = $listing -split '\r?\n' | Where-Object { $_ -match ('^[a-f0-9]{64}\s+\*?' + [regex]::Escape($asset) + '$') }
if (-not $row -or (Get-FileHash $installer -Algorithm SHA256).Hash -ne $row.Substring(0, 64)) { throw 'SHA-256 mismatch' }
if ($format -eq 'msi') {
    Start-Process msiexec.exe -ArgumentList "/i `"$installer`"" -Wait
} else {
    Start-Process $installer -Wait
}
```

Pour une installation manuelle des outils multimédias, utilisez WinGet. Ouvrez ensuite une nouvelle session Windows si le lanceur ne voit pas encore le `PATH` mis à jour. Vous pouvez aussi extraire une version compatible et ajouter son dossier `bin` à votre `PATH` utilisateur.

For manual media setup, use WinGet. Sign out and back in if the launcher still uses the old `PATH`. You can also extract a compatible build and add its `bin` folder to your user `PATH`.

```powershell
winget install --id Gyan.FFmpeg.Essentials --exact --source winget
# If needed / si nécessaire
winget install --id Microsoft.EdgeWebView2Runtime --exact --source winget
```

## Linux desktop installation

**Français.** Sur Ubuntu 24.04 x64, ouvrez le `.deb` avec un gestionnaire de paquets qui résout ses dépendances. Il installe notamment FFmpeg et les codecs GStreamer. L’AppImage utilise les bibliothèques de votre système. Installez-les depuis le gestionnaire de paquets, puis autorisez l’exécution de l’AppImage dans ses propriétés. L’application propose l’installation de FFmpeg quand PackageKit est disponible.

**English.** On Ubuntu 24.04 x64, open the `.deb` with a package manager that resolves dependencies. It installs FFmpeg and the GStreamer codecs. The AppImage uses system libraries. Install them through your package manager, then allow the AppImage to run in its file properties. The app offers to install FFmpeg when PackageKit is available.

### Terminal Linux · Linux terminal

Choisissez le format puis vérifiez le fichier avant de l’ouvrir. Les deux formats ciblent Ubuntu 24.04 x64.

Choose a format and verify the download before opening it. Both formats target Ubuntu 24.04 x64.

```bash
set -e
release=https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.1-alpha.1
format=deb # Or AppImage / ou AppImage
asset=amv-studio-ai_0.2.1_amd64.$format
curl -fLO "$release/$asset"
curl -fLo SHA256SUMS.txt "$release/SHA256SUMS.txt"
tr -d '\r' < SHA256SUMS.txt | awk -v file="$asset" '$2 == file || $2 == "*" file { print; found=1 } END { if (!found) exit 1 }' > AMV-SHA256SUM.txt
sha256sum --check AMV-SHA256SUM.txt
if [ "$format" = deb ]; then
  sudo apt install "./$asset"
else
  sudo apt install libfuse2t64 ffmpeg libwebkit2gtk-4.1-0 libgtk-3-0t64 \
    libayatana-appindicator3-1 gstreamer1.0-libav gstreamer1.0-plugins-good \
    ca-certificates curl tar xdg-utils
  chmod +x "$asset"
  "./$asset"
fi
```

Sur une installation minimale, installez d’abord `curl` et `ca-certificates` depuis APT. Pour contrôler le décodage H.264/AAC, installez `gstreamer1.0-tools` et vérifiez `gst-inspect-1.0 qtdemux`, `gst-inspect-1.0 avdec_h264` et `gst-inspect-1.0 avdec_aac`. PackageKit est facultatif. Ubuntu le fournit via `packagekit-tools`. Le bureau peut demander une autorisation Polkit lorsque l’application déclenche une installation.

On a minimal system, install `curl` and `ca-certificates` through APT first. To check H.264/AAC playback support, install `gstreamer1.0-tools` and run `gst-inspect-1.0 qtdemux`, `gst-inspect-1.0 avdec_h264` and `gst-inspect-1.0 avdec_aac`. PackageKit is optional. On Ubuntu it comes from `packagekit-tools`. The desktop may request Polkit authorization when the app starts an installation.

## Premier démarrage · First launch

**Français.** Choisissez **Montage essentiel** pour vérifier FFmpeg et FFprobe, **Configuration recommandée** pour ajouter Librosa et OpenCV (Search+), ou **Configuration personnalisée** pour choisir chaque outil. SigLIP 2, WD Tagger, CUDA et l’agent conversationnel sont facultatifs. L’application réutilise les installations compatibles et prépare Python, uv et les bibliothèques nécessaires dans ses dossiers locaux. Après une interruption, rouvrez l’assistant ou **Paramètres → Configuration** pour reprendre. Modifier la sélection ne désinstalle aucun pack.

Depuis l’accueil, **Ouvrir le montage** ouvre un brouillon dans l’éditeur, qui donne aussi accès au Dérushage et au Studio IA. Enregistrez le projet avant d’utiliser l’export, les copies de travail allégées ou l’agent local. Le Studio utilise Librosa selon votre préférence et sa disponibilité. L’analyse intégrée en Rust reste accessible.

**English.** Choose **Essential editing** to check FFmpeg and FFprobe, **Recommended setup** to add Librosa and OpenCV (Search+), or **Custom setup** to pick individual tools. SigLIP 2, WD Tagger, CUDA, and the conversational agent are optional. The app reuses compatible installations and sets up Python, uv, and the required libraries in its own folders. After an interruption, reopen the setup screen or go to **Settings → Setup** to resume. Changing your selection keeps installed packs in place.

On the home screen, **Open the editor** starts a draft in the editor, which also gives access to Shot review and AI Studio. Save the project before using export, editor proxies, or the local agent. Studio uses Librosa according to your preference and its availability. Built-in Rust analysis remains available.

## Inventaire des dépendances · Dependency inventory

| Portée / Scope | Composants / Components | Installation et vérification / Setup and checks |
| --- | --- | --- |
| Montage / Editing | FFmpeg + FFprobe ≥ 6.0, du même build / same build, avec `scdet`, `libx264`, AAC, décodeurs et multiplexeurs des formats utilisés | Windows x64: Gyan Essentials 9.1 par téléchargement privé ou build compatible sur PATH. Linux: FFmpeg via APT, PackageKit quand disponible, ou build compatible sur PATH. |
| Windows | Microsoft Edge WebView2 Evergreen, codecs système, DLL Windows et outils système `curl.exe` et `tar.exe` | L’EXE/MSI prend en charge WebView2. Windows 11 x64 est la cible de validation vierge. |
| Linux | WebKitGTK 4.1, GTK3, GLib/GIO, libayatana-appindicator3, GStreamer (base et good, démultiplexeur MP4, libav pour H.264/AAC), sortie audio système, certificats, curl, tar, xdg-utils | APT résout les dépendances du DEB et leurs bibliothèques transitives. L’AppImage de distribution utilise les mêmes bibliothèques hôtes et FUSE ou le mode d’extraction. PackageKit et Polkit servent uniquement à l’installation système assistée. |
| Analyse / Analysis | Rythme, énergie et sections Rust, détection `scdet`, index local et Search+ (métriques visuelles) | Analyse Rust et coupes FFmpeg fournies. Le pack visuel ajoute OpenCV headless 4.11.0.86 et NumPy 2.2.6. NVDEC demande un FFmpeg compatible, un GPU NVIDIA et son pilote. |
| Python privé / Private Python | uv 0.13.9, CPython 3.10.22 et roues vérifiées par SHA-256 | Les packs Linux/Windows x64 réutilisent les téléchargements applicatifs. Les verrous sont dans [workers](../workers). Les dépendances indirectes y sont épinglées. |
| Musique / Music | Librosa 0.11.0, NumPy 2.2.6, SciPy, Numba/llvmlite, SoundFile/libsndfile, soxr, scikit-learn, audioread et dépendances des roues | Installation, vérification de calcul et réparation depuis Studio ou Paramètres. Beat This! utilise séparément un worker local, ses deux modèles ONNX, ONNX Runtime et FFmpeg. Son pack public reste à qualifier. |
| Images / Image understanding | SigLIP 2 NaFlex, PyTorch 2.8 CPU ou CUDA 12.8, Transformers, Tokenizers, Safetensors, Pillow, NumPy et dépendances verrouillées | Installez SigLIP 2 dans **Compréhension des images / Image understanding**. CUDA est un pack distinct. La disponibilité dépend du pilote et d’un calcul de vérification. |
| Tags / Tagging | WD Tagger, modèles ViT v3 ou EVA02 Large v3, ONNX Runtime CPU, Pillow, NumPy | Sélection explicite dans **Compréhension des images / Image understanding**. Poids épinglés dans le manifeste WD. |
| Dérushage hybride préparé pour la prochaine version / Hybrid cuts prepared for the next release | TransNetV2, PyTorch CPU ou CUDA 12.8, prétraitement et décodage FFmpeg | Dans **Paramètres → Dérushage**, le téléchargement facultatif récupère environ 29 Mio depuis le dépôt officiel. Les poids sont convertis localement en Safetensors. Une installation qui dispose déjà de poids valides les réutilise. |
| Agent local / Local agent | llama.cpp b12757, Qwen3.5 9B Q4_K_M (~5,78 Go), projecteur FP16 (~0,92 Go), CPU ou CUDA 12.4 sous Windows, HTTP en loopback | **Agent IA local / Local AI agent** affiche la taille avant téléchargement. Windows CPU/CUDA et Linux x64 CPU sont proposés suivant le build. Qualification matérielle propre à chaque runtime. |
| Développement / Development | Node.js 22 (≥ 22.12), npm, Rust stable, compilateur C/C++ et SDK natifs, Vite et outils de bundling | Ces outils servent à compiler les sources. Voir ci-dessous. |

Le montage et l’export logiciel peuvent fonctionner sur CPU. Les options NVDEC, NVENC, PyTorch CUDA et llama.cpp CUDA ont des prérequis distincts. Aucune configuration minimale de RAM ou VRAM ne couvre encore tous les usages. Windows et Linux x64 sont les cibles de ce guide.

Editing and software export can run on CPU. NVDEC, NVENC, PyTorch CUDA, and llama.cpp CUDA have different hardware requirements. There is no validated RAM or VRAM minimum for every workload. This guide targets Windows and Linux x64.

## Installation manuelle de Librosa · Manual Librosa setup

Depuis un checkout autorisé, fermez AMV Studio AI. Installez `uv` depuis sa [release officielle](https://github.com/astral-sh/uv/releases/tag/0.13.9), ou via `winget install --id astral-sh.uv --exact --source winget` sous Windows. Ce script de maintenance utilise Node.js et le même verrou que l’installation assistée. Il refuse d’écraser un environnement existant.

From an authorized checkout, close AMV Studio AI. Install `uv` from its official release or through WinGet on Windows. The maintenance script requires Node.js and uses the same lock as assisted setup. It refuses to overwrite an existing environment.

```powershell
node workers/music/install.mjs (Join-Path $env:LOCALAPPDATA 'com.amvstudio.ai')
```

```bash
node workers/music/install.mjs "${XDG_DATA_HOME:-$HOME/.local/share}/com.amvstudio.ai"
```

## From source · Compiler les sources

Sous Windows, installez Rust stable MSVC, le workload C++ Desktop des Visual Studio Build Tools, le SDK Windows, WebView2, Node.js 22 et FFmpeg. Sous Ubuntu 24.04, installez Rust stable et Node.js 22 depuis leurs distributions officielles, puis les bibliothèques système ci-dessous.

On Windows, install stable Rust MSVC, the Visual Studio Build Tools Desktop C++ workload, the Windows SDK, WebView2, Node.js 22, and FFmpeg. On Ubuntu 24.04, install stable Rust and Node.js 22 from their official distributions, then install the system packages below.

```bash
sudo apt update
sudo apt install --no-install-recommends build-essential ca-certificates curl file ffmpeg \
  gstreamer1.0-libav gstreamer1.0-plugins-good gstreamer1.0-tools libayatana-appindicator3-dev \
  libfuse2t64 libgtk-3-dev libssl-dev libwebkit2gtk-4.1-dev libxdo-dev librsvg2-dev patchelf xdg-utils
```

Ouvrez la racine d’un checkout autorisé. Sous PowerShell, utilisez `npm.cmd` si la politique de scripts bloque `npm.ps1`. Run these commands from an authorized checkout.

```sh
node --version
rustc --version
npm ci
node scripts/check-ffmpeg-compat.mjs
cargo check --locked --manifest-path src-tauri/Cargo.toml
npm run tauri -- dev
```

Installeurs Windows / Windows installers

```powershell
node scripts/build-windows-release.mjs
```

Installeurs Linux / Linux packages

```bash
npm run tauri -- build --bundles deb -- --locked
deb=(src-tauri/target/release/bundle/deb/*.deb)
bash scripts/build-linux-appimage.sh "${deb[0]}" \
  "src-tauri/target/release/bundle/appimage/$(basename "${deb[0]}" .deb).AppImage" \
  src-tauri/target/release/amv-studio-ai
```

## Mises à jour signées · Signed updates

Dans **Paramètres → Mises à jour**, la recherche peut s’effectuer au démarrage ou à la demande. L’application affiche les notes dans la langue choisie et vérifie la signature Tauri et la version du paquet. Fermez les projets et laissez les tâches en cours se terminer avant l’installation. Windows conserve le format installé. L’AppImage doit se trouver dans un dossier accessible en écriture. Pour le DEB, l’application enregistre le paquet vérifié dans Téléchargements. Fermez-la, puis installez ce fichier avec votre gestionnaire de paquets.

In **Settings → Updates**, check at startup or on demand. The app displays notes in the selected language and verifies the Tauri signature and package version. Close projects and let running tasks finish before installation. Windows keeps the installed format. The AppImage must be in a writable directory. For DEB, the app saves the verified package in Downloads. Close the app and install the file with your package manager.

## Mise à niveau manuelle et dépannage · Manual upgrade and troubleshooting

- **Mise à niveau manuelle / Manual upgrade.** Fermez l’application et utilisez le nouvel installateur du même format. / Close the app and use the newer installer of the same format.
- **Désinstallation / Removal.** Utilisez **Applications installées** pour Windows, `sudo apt remove amv-studio-ai` pour le DEB ou supprimez le fichier AppImage. Conservez vos `.amvproj`, les médias originaux et les dossiers applicatifs si vous souhaitez réutiliser les modules, caches et index.
- **Image ou son absent / Preview unavailable.** Comparez avec un MP4 H.264/AAC ou MP3 dont la lecture fonctionne sur le système. Sous Linux, vérifiez les plugins GStreamer, le périphérique de sortie et le volume. Une VM qui n’expose que `auto_null` et aucune carte dans `/proc/asound/cards` ne permet pas de valider la sortie audio.
- **Échec d’un téléchargement / Download failed.** Vérifiez l’espace disque, la connexion et les certificats. Relancez l’installation dans Paramètres. Les détails techniques du résultat aident à identifier la cause.
- **Signaler un bug / Report a bug.** Joignez la version, le format d’installateur, le système, les étapes et les détails techniques utiles. Retirez les chemins personnels et les données de projet avant l’envoi. [Signalement / Issue tracker](https://github.com/yumeruw/amv-studio-ai-preview/issues)

[Préversion v0.2.1-alpha.1](https://github.com/yumeruw/amv-studio-ai-preview/releases/tag/v0.2.1-alpha.1) · [Gyan FFmpeg 9.1](https://github.com/GyanD/codexffmpeg/releases/expanded_assets/9.1) · [FFmpeg source code](https://github.com/FFmpeg/FFmpeg/tree/74e4393595) · [Notices tierces / Third-party notices](../THIRD_PARTY_NOTICES.md)

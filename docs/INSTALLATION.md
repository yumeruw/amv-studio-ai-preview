# Installer AMV STUDIO AI · Install AMV STUDIO AI

Les installateurs ci-dessous proposent la **0.2.2-alpha.1**. La branche `main` contient les sources de la 0.2.3 en développement.

The installers below give you **0.2.2-alpha.1**. The `main` branch contains the development version of 0.2.3.

## Windows desktop installation

**Français.** Sur Windows x64, ouvrez le `-setup.exe` ou le `.msi`. Si WebView2 manque, l’installateur lance le programme Microsoft Evergreen en ligne. Au premier lancement, l’assistant vérifie FFmpeg et FFprobe et peut préparer une copie privée si nécessaire.

**English.** On Windows x64, open the `-setup.exe` or `.msi`. If WebView2 is missing, the installer runs Microsoft’s online Evergreen bootstrapper. On first launch, setup checks FFmpeg and FFprobe and can prepare a private copy if needed.

**Agent IA local facultatif.** Sous Windows, si l’agent signale que Visual C++ manque, installez ou réparez le [redistribuable Microsoft Visual C++ x64](https://aka.ms/vc14/vc_redist.x64.exe), puis relancez votre demande. Les fichiers du modèle restent utilisables. Le montage classique reste disponible pendant ce temps.

**Optional local AI agent.** On Windows, if the agent reports a missing runtime, install or repair the [Microsoft Visual C++ x64 Redistributable](https://aka.ms/vc14/vc_redist.x64.exe) and retry your request. You can keep editing and reuse the downloaded model.

Les installateurs distribués pour cette préversion n’ont pas de signature Authenticode. Windows peut indiquer que l’éditeur est inconnu. La vérification des mises à jour signées par Tauri est décrite plus bas.

The installers for this preview have no Authenticode signature. Windows may identify the publisher as unknown. Tauri update verification is described below.

[Microsoft WebView2](https://developer.microsoft.com/microsoft-edge/webview2/#download) · [FFmpeg downloads for Windows](https://ffmpeg.org/download.html#build-windows)

### Terminal Windows · Windows terminal

Choisissez `exe` pour installer l’application sur votre compte ou `msi` pour tous les utilisateurs. Le MSI demande des droits d’administrateur. Pour une autre préversion, utilisez le tag et le nom du fichier de sa page GitHub.

Choose `exe` to install the app for your account or `msi` for all users. The MSI requires administrator privileges. For another preview, use the tag and filenames listed on its GitHub release page.

```powershell
$release = 'https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1'
$format = 'exe'
$asset = if ($format -eq 'msi') { 'amv-studio-ai_0.2.2_x64_en-US.msi' } else { 'amv-studio-ai_0.2.2_x64-setup.exe' }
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
release=https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.2.2-alpha.1
format=deb # Or AppImage / ou AppImage
asset=amv-studio-ai_0.2.2_amd64.$format
curl -fLO "$release/$asset"
curl -fLo SHA256SUMS.txt "$release/SHA256SUMS.txt"
tr -d '\r' < SHA256SUMS.txt | awk -v file="$asset" '$2 == file || $2 == "*" file { print; found=1 } END { if (!found) exit 1 }' > AMV-SHA256SUM.txt
sha256sum --check AMV-SHA256SUM.txt
if [ "$format" = deb ]; then
  sudo apt install "./$asset"
else
  sudo apt install fuse3 libfuse2t64 ffmpeg libwebkit2gtk-4.1-0 libgtk-3-0t64 \
    libayatana-appindicator3-1 gstreamer1.0-libav gstreamer1.0-plugins-good \
    ca-certificates curl tar xdg-utils
  chmod +x "$asset"
  "./$asset"
fi
```

Si l’AppImage signale que `fusermount` est introuvable, installez `fuse3` sur Ubuntu 24.04. Si le système interdit le montage, lancez le fichier vérifié en mode extraction avec `APPIMAGE_EXTRACT_AND_RUN=1 "./$asset"` dans le même terminal.

If the AppImage reports that it cannot find `fusermount`, install `fuse3` on Ubuntu 24.04. If the system blocks mounting, run the verified file in extraction mode with `APPIMAGE_EXTRACT_AND_RUN=1 "./$asset"` in the same terminal.

Sur une installation minimale, installez d’abord `curl` et `ca-certificates` depuis APT. Pour contrôler le décodage H.264/AAC, installez `gstreamer1.0-tools` et vérifiez `gst-inspect-1.0 qtdemux`, `gst-inspect-1.0 avdec_h264` et `gst-inspect-1.0 avdec_aac`. PackageKit est facultatif. Ubuntu le fournit via `packagekit-tools`. Le bureau peut demander une autorisation Polkit lorsque l’application déclenche une installation.

On a minimal system, install `curl` and `ca-certificates` through APT first. To check H.264/AAC playback support, install `gstreamer1.0-tools` and run `gst-inspect-1.0 qtdemux`, `gst-inspect-1.0 avdec_h264` and `gst-inspect-1.0 avdec_aac`. PackageKit is optional. On Ubuntu it comes from `packagekit-tools`. The desktop may request Polkit authorization when the app starts an installation.

## Premier démarrage · First launch

**Français.** Choisissez **Montage essentiel** pour vérifier FFmpeg et FFprobe, **Configuration recommandée** pour ajouter Librosa et OpenCV (Search+), ou **Configuration personnalisée** pour choisir chaque outil. SigLIP 2, WD Tagger, CUDA et l’agent conversationnel sont facultatifs. L’application réutilise les installations compatibles et prépare Python, uv et les bibliothèques nécessaires dans ses dossiers locaux. Après une interruption, rouvrez l’assistant ou **Paramètres → Configuration** pour reprendre. Modifier la sélection ne désinstalle aucun pack.

Depuis l’accueil, **Créer ou ouvrir un projet** donne accès au Montage et au Studio IA. **Dérushage** s’ouvre aussi sans projet et les traitements autorisés continuent pendant la navigation. Les trois détecteurs sont FFmpeg, AMV Tools classique et TransNetV2 hybride. Le téléchargement des poids TransNetV2 est facultatif dans les paramètres du Dérushage. Le Studio utilise Librosa selon votre préférence et sa disponibilité. L’analyse intégrée en Rust reste accessible.

**English.** Choose **Essential editing** to check FFmpeg and FFprobe, **Recommended setup** to add Librosa and OpenCV (Search+), or **Custom setup** to pick individual tools. SigLIP 2, WD Tagger, CUDA, and the conversational agent are optional. The app reuses compatible installations and sets up Python, uv, and the required libraries in its own folders. After an interruption, reopen the setup screen or go to **Settings → Setup** to resume. Changing your selection keeps installed packs in place.

On the home screen, **Create or open a project** gives access to Montage and AI Studio. **Shot review** also works independently, and authorised jobs continue as you navigate. The three detectors are FFmpeg, AMV Tools classic, and TransNetV2 hybrid. The optional TransNetV2 weights are available from the shot review settings. Studio uses Librosa according to your preference and its availability. Built-in Rust analysis remains available.

### Beat This! · facultatif / optional

**0.2.3 uniquement.** Si vous avez installé la 0.2.2, utilisez Librosa ou l’analyse intégrée. Le bouton d’installation de Beat This! n’apparaît pas dans cette version.

**0.2.3 only.** If you installed 0.2.2, use Librosa or the built-in analysis. That version has no Beat This! installation button.

**Français.** Dans les paramètres, recherchez **Beat This!**, cliquez sur **Installer Beat This!** puis confirmez le téléchargement depuis GitHub. Les deux modèles occupent environ 11 Mo. L’application contrôle leurs empreintes et teste un rythme sur le processeur. Choisissez ensuite Beat This! dans le Studio ou comme moteur musical par défaut. La limite est de 15 minutes par morceau. Vous pouvez retirer les modèles ici et retrouver les repères déjà enregistrés.

**English.** Search Settings for **Beat This!**, choose **Install Beat This!** and confirm the GitHub download. The two models use about 11 MB. The app checks both files and tests a beat pattern on the CPU. Select Beat This! in Studio or set it as your default music engine. The limit is 15 minutes per track. Removing the models keeps your saved beat grids.

**Terminal.** Pour une installation manuelle, téléchargez les deux fichiers de la [révision épinglée](https://github.com/danigb/beat-this-rs/tree/1ae768e78f1ad83b0ed3886241dc29ffde853c40/models). Contrôlez les empreintes avec `Get-FileHash -Algorithm SHA256` ou `sha256sum`, puis placez les fichiers dans le dossier ci-dessous. Cliquez sur **Vérifier Beat This!** pour lancer le test. / For manual setup, download both files from the pinned revision. Verify their hashes with `Get-FileHash -Algorithm SHA256` or `sha256sum`, then copy them to the directory below and run **Check Beat This!** in Settings.

- Windows · `%LOCALAPPDATA%\com.amvstudio.ai\beat-this-small-v1`
- Linux · `${XDG_DATA_HOME:-$HOME/.local/share}/com.amvstudio.ai/beat-this-small-v1`

| Fichier / File | SHA-256 |
| --- | --- |
| `beat_this_small.onnx` | `a5f8d39d989f31859454ba27afe61c5317ca95e4d9373e6853e5361b8937172f` |
| `mel_spectrogram.onnx` | `fdd59e65c515331308e4c8841edf99972deca646bdf6197744c2a5b7755e3de9` |

## Inventaire des dépendances · Dependency inventory

| Portée / Scope | Composants / Components | Installation et vérification / Setup and checks |
| --- | --- | --- |
| Montage / Editing | FFmpeg + FFprobe ≥ 6.0, du même build / same build, avec `scdet`, `libx264`, AAC, décodeurs et multiplexeurs des formats utilisés | Windows x64: Gyan Essentials 9.1 par téléchargement privé ou build compatible sur PATH. Linux: FFmpeg via APT, PackageKit quand disponible, ou build compatible sur PATH. |
| Windows | Microsoft Edge WebView2 Evergreen, codecs système, DLL Windows et outils système `curl.exe` et `tar.exe` | L’EXE/MSI prend en charge WebView2. Windows 11 x64 est la cible de validation vierge. |
| Linux | WebKitGTK 4.1, GTK3, GLib/GIO, libayatana-appindicator3, GStreamer (base et good, démultiplexeur MP4, libav pour H.264/AAC), sortie audio système, certificats, curl, tar, xdg-utils | APT résout les dépendances du DEB et leurs bibliothèques transitives. L’AppImage de distribution utilise les mêmes bibliothèques hôtes et FUSE ou le mode d’extraction. PackageKit et Polkit servent uniquement à l’installation système assistée. |
| Analyse / Analysis | Rythme, énergie et sections Rust, détection `scdet`, index local et Search+ (métriques visuelles) | Analyse Rust et coupes FFmpeg fournies. Le pack visuel ajoute OpenCV headless 4.11.0.86 et NumPy 2.2.6. NVDEC demande un FFmpeg compatible, un GPU NVIDIA et son pilote. |
| Python privé / Private Python | uv 0.13.9, CPython 3.10.22 et roues vérifiées par SHA-256 | Les packs Linux/Windows x64 réutilisent les téléchargements applicatifs. Les verrous sont dans [workers](../workers). Les dépendances indirectes y sont épinglées. |
| Musique / Music | Librosa 0.11.0, NumPy 2.2.6, SciPy, Numba/llvmlite, SoundFile/libsndfile, soxr, scikit-learn, audioread et dépendances des roues | Installation, vérification de calcul et réparation depuis Studio ou Paramètres. Beat This! utilise séparément FFmpeg, deux modèles ONNX facultatifs et le moteur RTen sur CPU. |
| Images / Image understanding | SigLIP 2 NaFlex, PyTorch 2.8 CPU ou CUDA 12.8, Transformers, Tokenizers, Safetensors, Pillow, NumPy et dépendances verrouillées | Installez SigLIP 2 dans **Compréhension des images / Image understanding**. CUDA est un pack distinct. La disponibilité dépend du pilote et d’un calcul de vérification. |
| Tags / Tagging | WD Tagger, modèles ViT v3 ou EVA02 Large v3, ONNX Runtime CPU, Pillow, NumPy | Sélection explicite dans **Compréhension des images / Image understanding**. Poids épinglés dans le manifeste WD. |
| Dérushage hybride / Hybrid cuts | TransNetV2, PyTorch CPU ou CUDA 12.8, prétraitement et décodage FFmpeg | Dans **Paramètres → Dérushage**, le téléchargement facultatif récupère environ 29 Mio depuis le dépôt officiel. Les poids sont convertis localement en Safetensors. Une installation qui dispose déjà de poids valides les réutilise. |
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

Ouvrez un terminal à la racine du dépôt. Sous PowerShell, utilisez `npm.cmd` si la politique de scripts bloque `npm.ps1`.

Run these commands from the repository root. If PowerShell blocks `npm.ps1`, use `npm.cmd`.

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

[Préversion v0.2.2-alpha.1](https://github.com/yumeruw/amv-studio-ai-preview/releases/tag/v0.2.2-alpha.1) · [Gyan FFmpeg 9.1](https://github.com/GyanD/codexffmpeg/releases/expanded_assets/9.1) · [FFmpeg source code](https://github.com/FFmpeg/FFmpeg/tree/74e4393595) · [Notices tierces / Third-party notices](../THIRD_PARTY_NOTICES.md)

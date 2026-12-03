# Installer AMV STUDIO AI · Install AMV STUDIO AI

## Windows desktop installation

**Français.** Sur Windows x64, ouvrez le `-setup.exe` ou le `.msi`. Si WebView2 manque, l’installateur lance le programme Microsoft Evergreen en ligne. Sur l’accueil, cliquez sur **Installer FFmpeg** si les outils multimédias ne sont pas disponibles. L’application reconnaît les installations compatibles et peut télécharger une copie privée de FFmpeg et FFprobe.

**English.** On Windows x64, open the `-setup.exe` or `.msi`. If WebView2 is missing, the installer runs Microsoft’s online Evergreen bootstrapper. On the welcome screen, select **Install FFmpeg** if the media tools are missing. The app detects compatible installations and can download a private copy of FFmpeg and FFprobe.

[Microsoft WebView2](https://developer.microsoft.com/microsoft-edge/webview2/#download) · [FFmpeg downloads for Windows](https://ffmpeg.org/download.html#build-windows)

### Terminal Windows · Windows terminal

Les commandes utilisent les noms vérifiés de l’alpha publique. Choisissez `exe` ou `msi`. Pour une autre préversion, adaptez le tag et le numéro des fichiers selon sa Release.

These commands use the verified public alpha filenames. Choose `exe` or `msi`. For another release, update the tag and filenames to match its download assets.

```powershell
$release = 'https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.1.0-alpha.1'
$format = 'exe'
$asset = if ($format -eq 'msi') { 'amv-studio-ai_0.1.0_x64_en-US.msi' } else { 'amv-studio-ai_0.1.0_x64-setup.exe' }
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

Pour installer manuellement les outils multimédias, utilisez WinGet. Ouvrez ensuite une nouvelle session Windows si le lanceur ne voit pas encore le PATH mis à jour. Vous pouvez aussi extraire une version compatible et ajouter son dossier `bin` à votre PATH utilisateur.

For manual media setup, use WinGet. Sign out and back in if the launcher still uses the old PATH. You can also extract a compatible build and add its `bin` folder to your user PATH.

```powershell
winget install --id Gyan.FFmpeg.Essentials --exact --source winget
# If needed / si nécessaire
winget install --id Microsoft.EdgeWebView2Runtime --exact --source winget
```

## Linux desktop installation

**Français.** Sur Ubuntu 24.04 x64, ouvrez le `.deb` avec un gestionnaire de paquets qui résout ses dépendances. Il installe notamment FFmpeg et les codecs GStreamer. L’AppImage utilise les bibliothèques de votre système. Installez-les depuis le gestionnaire de paquets, puis autorisez l’exécution de l’AppImage dans ses propriétés. L’application propose l’installation de FFmpeg quand PackageKit est disponible.

**English.** On Ubuntu 24.04 x64, open the `.deb` with a package manager that resolves dependencies. It installs FFmpeg and the GStreamer codecs. The AppImage uses system libraries. Install them through your package manager, then allow the AppImage to run in its file properties. The app offers to install FFmpeg when PackageKit is available.

### Terminal Linux · Linux terminal

Choisissez le format puis vérifiez l’archive avant de l’ouvrir. Les deux formats ciblent Ubuntu 24.04 x64. Sur Kali, la validation reste à compléter.

Choose a format and verify the download before opening it. Both formats target Ubuntu 24.04 x64. Testing on Kali is still incomplete.

```bash
set -e
release=https://github.com/yumeruw/amv-studio-ai-preview/releases/download/v0.1.0-alpha.1
format=deb # Or AppImage / ou AppImage
asset=amv-studio-ai_0.1.0_amd64.$format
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

**Français.** L’accueil vérifie FFmpeg et FFprobe. Le même contrôle est accessible dans **Paramètres → Général → Outils multimédias**. **Ouvrir le montage** ouvre un brouillon en mémoire. Les boutons **Montage**, **Dérushage** et **Studio IA** utilisent le même projet. Vous pouvez importer vos médias immédiatement et enregistrer le projet quand vous le souhaitez. L’export, les proxys de Montage et l’agent local nécessitent un fichier projet enregistré.

Dans **Studio IA**, choisissez une musique. Si Librosa est indisponible sur un nouveau projet, le Studio affiche l’analyse intégrée et propose **Installer Librosa** ou **Réparer Librosa**. Le contrôle est aussi disponible dans **Paramètres → Musique**. Une installation interrompue peut être relancée. Le premier calcul Librosa peut prendre plus de temps que les suivants.

**English.** The welcome screen checks FFmpeg and FFprobe. The same check is available in **Settings → General → Media tools**. **Open the editor** opens an in-memory draft. **Montage**, **Shot review**, and **AI Studio** share the same project. Import media immediately and save when you’re ready. Export, editor proxies, and the local agent require a saved project file.

Choose a song in **AI Studio**. If Librosa is unavailable for a new project, Studio displays built-in analysis and offers **Install Librosa** or **Repair Librosa**. These controls are also available in **Settings → Music**. Retry an interrupted installation from the same screen. The first Librosa analysis can take longer than subsequent runs.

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
| Dérushage hybride / Hybrid cuts | TransNetV2, poids privés vérifiés, PyTorch CPU ou CUDA 12.8, prétraitement et décodage FFmpeg | Disponible uniquement avec un build et des poids qualifiés. Les autres détecteurs restent disponibles. |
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
  "src-tauri/target/release/bundle/appimage/$(basename "${deb[0]}" .deb).AppImage"
```

## Mise à niveau et dépannage · Updates and troubleshooting

- **Mise à niveau / Upgrade.** Fermez AMV Studio AI et ouvrez l’installateur plus récent du même format. Pour un DEB, passez le nouveau fichier à `apt install`. Remplacez le fichier AppImage à l’emplacement de votre choix. Vérifiez la réouverture d’un fichier `.amvproj` et l’accès à ses sources.
- **Désinstallation / Removal.** Utilisez **Applications installées** pour Windows, `sudo apt remove amv-studio-ai` pour le DEB ou supprimez le fichier AppImage. Conservez vos `.amvproj`, les médias originaux et les dossiers applicatifs si vous souhaitez réutiliser les modules, caches et index.
- **Image ou son absent / Preview unavailable.** Comparez avec un MP4 H.264/AAC ou MP3 dont la lecture fonctionne sur le système. Sous Linux, vérifiez les plugins GStreamer, le périphérique de sortie et le volume. Une VM qui n’expose que `auto_null` et aucune carte dans `/proc/asound/cards` ne permet pas de valider la sortie audio.
- **Échec d’un téléchargement / Download failed.** Vérifiez l’espace disque, la connexion et les certificats. Relancez l’installation dans Paramètres. Les détails techniques du résultat aident à identifier la cause.
- **Signaler un bug / Report a bug.** Joignez la version, le format d’installateur, le système, les étapes et les détails techniques utiles. Retirez les chemins personnels et les données de projet avant l’envoi. [Signalement / Issue tracker](https://github.com/yumeruw/amv-studio-ai-preview/issues)

Sources de distribution / Distribution sources: [alpha publique](https://github.com/yumeruw/amv-studio-ai-preview/releases/tag/v0.1.0-alpha.1) · [Gyan FFmpeg 9.1 et empreintes](https://github.com/GyanD/codexffmpeg/releases/expanded_assets/9.1) · [code source FFmpeg correspondant](https://github.com/FFmpeg/FFmpeg/tree/74e4393595) · [conditions des composants](../THIRD_PARTY_NOTICES.md).

# Publishing an alpha

For updater-enabled builds, follow [Signed alpha updates](#signed-alpha-updates) in addition to the qualification below. Existing installations without the updater need the first updater-enabled installer once.

1. Prepare a filtered candidate in a separate checkout based on the [public repository](https://github.com/yumeruw/amv-studio-ai-preview). Verify file contents and commit metadata before pushing the reviewed revision. Keep private history, reports and media out of the public tree. The tag `v0.2.3-alpha.1` uses numeric version `0.2.3` in both npm manifests, both Rust manifests and `src-tauri/tauri.conf.json`. Increase the numeric package version for each new build intended to upgrade an installed MSI.
2. Run the Windows and Linux workflows for that revision. They check formatting, DevTools, the frontend, Rust and the installer builds. A manual workflow run can provide build candidates. On Windows, use `node scripts/build-windows-release.mjs` after `npm ci` to remap compiler paths and check the executable before packaging. On Linux, build the DEB with Tauri and use `bash scripts/build-linux-appimage.sh <deb> <AppImage> <unbundled-binary>` to package the same payload. Pass the original Tauri executable from the same build. Keep the revision and the tested binaries together.
3. Test the `.exe` and `.msi` separately on Windows with WebView2 and FFmpeg. Test `.deb` dependency resolution and the AppImage launch on Ubuntu 24.04. Check that the installer can install and remove the app, that the app can import and export a synthetic clip, and that the production WebView offers no inspector through F12, Ctrl+Shift+I or its menus. Record the OS, versions and results for each file.
4. Inspect the files distributed by each package, including platform components and provisioning programs. Include the required license notices and corresponding source where applicable. Keep model weights and optional runtimes out of the installers. Check Windows Authenticode status and state whether the binaries and installers are signed. [Third-party notices](../THIRD_PARTY_NOTICES.md)
5. From the four tested files and any accompanying notices, generate `SHA256SUMS.txt` in the form `<sha256>  <filename>`. Verify the list against the upload. Create a GitHub prerelease at the tested commit, then check every asset and its digest from the published release. Update the English and French Downloads sections with the actual asset links.

## Recette de publication

Sous Windows, lancez `node scripts/build-windows-release.mjs` après `npm ci`. Pour vérifier l’exécutable seul, ajoutez `--no-bundle`. Le script remplace les chemins locaux pendant la compilation et vérifie le résultat avant de créer les installateurs. Gardez les versions de travail sur votre ordinateur.

Sur la révision publique, lancez les workflows Windows et Linux et identifiez les quatre installateurs issus de la même révision. Validez l’installation, le démarrage, l’import et l’export d’un média synthétique, la désinstallation et l’absence d’inspecteur. Relevez les composants effectivement redistribués, leurs notices et leurs obligations, puis calculez les empreintes SHA-256. Créez la préversion depuis la révision testée. Indiquez l’état de la signature Windows dans ses notes et ajoutez les liens des fichiers publiés aux deux README.

## Signed alpha updates

The app reads `alpha.json` on the dedicated `updater-alpha` GitHub prerelease in `yumeruw/amv-studio-ai-preview`. It installs raw NSIS, MSI and AppImage Tauri v2 artifacts. The DEB is downloaded and verified by the same Tauri plugin, then saved to Downloads with no overwrite. The user closes the app and installs it through the system package manager. Each Windows installation selects its own installer type from its Tauri bundle marker. The Linux repack step changes the same marker in the AppImage's copy of the binary. The original DEB keeps its DEB marker.

For AppImage, Tauri verifies and installs the update into a private staging directory beside the running file. The app replaces that file by an atomic rename once the new image is ready. This keeps the original executable available if the process stops during staging.

The updater is disabled when its bundled public key is empty. The production key is added to the reviewed source before building the first updater-enabled candidates. Never use a test key in public candidates. The channel uses strictly increasing **numeric application versions** for all packages, including MSI. A tag such as `v0.2.3-alpha.1` carries app version `0.2.3` in the five version files, manifest and signature. A later alpha intended to update users must increase the numeric part. The `updater-alpha` tag is a channel pointer, not a software build. Beta and stable workflows do not publish this pointer. Before shipping an updater-enabled beta or stable build, configure and qualify its own channel.

### Create and back up the production key

1. Use a trusted signing workstation and an encrypted location outside every checkout, sync folder and automation context. On that workstation, install the Tauri CLI version pinned in the reviewed checkout’s `package-lock.json`. Disconnect from the network for key generation and signing.
2. Run `npm run tauri -- signer generate --write-keys /secure/offline/amv-updater.key` in your own terminal. Use the hidden password prompt and a strong unique password. Keep the `.key` file and password out of shells with tracing, CI jobs, prompts, agent chats, logs and release uploads. Copy only the `.key.pub` text into `plugins.updater.pubkey` in `src-tauri/tauri.conf.json`. Have a second maintainer compare the public-key fingerprint with the copy from the signing workstation.
3. Keep at least two encrypted backups of the private key in separate controlled locations. Store the passphrase separately in an access-controlled vault. Test a restore offline by signing a disposable file and verifying against the pinned public key. If the private key is lost or compromised, stop serving the channel. A replacement key requires a manually distributed bootstrap for users with the old trust anchor. Treat suspected compromise as a release incident before re-enabling updates.

#### Commandes PowerShell pour le responsable de la clé

Sur le poste de signature, installez d’abord les dépendances verrouillées avec `npm ci` depuis le dépôt revu et rendez `minisign` disponible. Coupez ensuite le réseau. Ouvrez votre propre console PowerShell interactive, sans transcription, à la racine du dépôt. Remplacez `X:`, `Y:` et `Z:` par les lettres de trois volumes NTFS distincts déjà chiffrés, déverrouillés et hors des dossiers synchronisés. Les deux supports de sauvegarde doivent être conservés séparément. Utilisez une console élevée si Windows l’exige pour lire l’état de BitLocker.

```powershell
$ErrorActionPreference = 'Stop'
$signingVolume = 'X:'
$backupVolumes = @('Y:', 'Z:')
$volumes = @($signingVolume) + $backupVolumes
if (($volumes | Sort-Object -Unique).Count -ne 3) { throw 'Choisir trois volumes distincts.' }
foreach ($volume in $volumes) {
    $bitlocker = Get-BitLockerVolume -MountPoint $volume
    if (!$bitlocker -or $bitlocker.VolumeStatus -ne 'FullyEncrypted' -or $bitlocker.ProtectionStatus -ne 'On' -or $bitlocker.LockStatus -ne 'Unlocked') {
        throw "Volume $volume non prêt pour le stockage de la clé."
    }
    if ((Get-Volume -DriveLetter $volume[0]).FileSystem -ne 'NTFS') { throw "NTFS requis sur $volume." }
}
$tauriCli = (Resolve-Path '.\node_modules\@tauri-apps\cli\tauri.js').Path
$ownerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
foreach ($name in @('TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PATH', 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD', 'TAURI_PRIVATE_KEY', 'TAURI_PRIVATE_KEY_PATH', 'TAURI_PRIVATE_KEY_PASSWORD')) {
    if (Test-Path "Env:$name") { throw "Ouvrir une nouvelle console sans la variable $name." }
}

function New-AmvKeyDirectory([string]$Path) {
    if (Test-Path -LiteralPath $Path) { throw "Le dossier existe déjà. $Path" }
    New-Item -ItemType Directory -Path $Path | Out-Null
    & icacls.exe $Path /inheritancelevel:r /grant:r "*${ownerSid}:(OI)(CI)F" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Impossible de protéger le dossier $Path." }
    $Path
}

$keyDir = New-AmvKeyDirectory "$signingVolume\AMV-Updater-Signing"
$privateKey = Join-Path $keyDir 'amv-updater.key'
$publicKey = "$privateKey.pub"
Remove-Item Env:CI -ErrorAction SilentlyContinue
& node $tauriCli signer generate --write-keys $privateKey
if ($LASTEXITCODE -ne 0) { throw 'Échec de la génération.' }

$backupKeys = @(
    foreach ($volume in $backupVolumes) {
        $backupDir = New-AmvKeyDirectory "$volume\AMV-Updater-Backup"
        Copy-Item -LiteralPath $privateKey, $publicKey -Destination $backupDir
        foreach ($original in @($privateKey, $publicKey)) {
            $copy = Join-Path $backupDir (Split-Path -Leaf $original)
            if ((Get-FileHash -LiteralPath $original).Hash -ne (Get-FileHash -LiteralPath $copy).Hash) {
                throw "Copie différente sur $volume."
            }
        }
        Join-Path $backupDir 'amv-updater.key'
    }
)
Get-FileHash -LiteralPath $publicKey -Algorithm SHA256
```

Saisissez une phrase de passe forte et non vide dans l’invite de Tauri. Conservez-la dans un coffre distinct des supports. Vérifiez ensuite que chacune des deux sauvegardes peut réellement signer un fichier avec cette phrase de passe. Exécutez le bloc suivant dans la même console. Tauri demande la phrase de passe directement au terminal.

```powershell
$trialDir = New-AmvKeyDirectory (Join-Path $keyDir ('restore-' + [guid]::NewGuid().ToString('N')))
try {
    $minisignKey = Join-Path $trialDir 'updater.pub'
    [IO.File]::WriteAllBytes($minisignKey, [Convert]::FromBase64String((Get-Content -Raw -LiteralPath $publicKey).Trim()))
    for ($i = 0; $i -lt $backupKeys.Count; $i++) {
        $sample = Join-Path $trialDir "restore-$i.txt"
        Set-Content -LiteralPath $sample -Value 'AMV updater offline restore test' -Encoding ascii
        & node $tauriCli signer sign --private-key-path $backupKeys[$i] --app-version 0.0.1 $sample
        if ($LASTEXITCODE -ne 0) { throw "Déchiffrement ou signature impossible pour la copie $i." }
        $signature = "$sample.minisig"
        [IO.File]::WriteAllBytes($signature, [Convert]::FromBase64String((Get-Content -Raw -LiteralPath "$sample.sig").Trim()))
        & minisign -V -m $sample -p $minisignKey -x $signature -q
        if ($LASTEXITCODE -ne 0) { throw "La copie $i ne correspond pas à la clé publique." }
    }
} finally {
    Get-ChildItem -LiteralPath $trialDir -File | Remove-Item
    Remove-Item -LiteralPath $trialDir
}
```

Éjectez les supports et rangez-les séparément. Seul le contenu de `amv-updater.key.pub` va dans `plugins.updater.pubkey`. Vérifiez son empreinte avant de construire les premiers paquets. [Signature Tauri](https://v2.tauri.app/plugin/updater/) · [État BitLocker](https://learn.microsoft.com/en-us/windows/security/operating-system-security/data-protection/bitlocker/operations-guide?tabs=powershell) · [Droits NTFS](https://learn.microsoft.com/fr-fr/windows-server/administration/windows-commands/icacls)

### Build, qualify and sign

1. Run the existing Windows and Linux candidate workflows for the same reviewed tagged revision with the public key in place. `RELEASE_CHANNEL=alpha RELEASE_TAG=v0.2.3-alpha.1 node .github/scripts/validate-release-version.mjs` verifies the version files. Retain the source revision, exact candidates, hashes and license notices. The updater signatures differ from Windows Authenticode. Record Authenticode status and apply it, if available, **before** computing the updater signatures.
2. In separate isolated profiles, upgrade from the previous updater-enabled build with NSIS, MSI and a writable normally mounted AppImage. Compare version, installed format and persisted projects, language and settings, project media authorizations, Dérushage indices and model directories. On DEB, save the verified package and run `sudo apt install ./amv-studio-ai_<version>_amd64.deb` in Downloads after closing the app. Follow the platform steps in the [installation guide](INSTALLATION.md). Keep the qualification record with the artifacts. The first rollout needs an internal pair of builds to exercise the update. Use distinct throwaway keys, a disposable HTTPS endpoint and isolated profiles for that pair.
3. On the offline workstation, place the four qualified, final artifacts in `stage/`. Set `TAURI_SIGNING_PRIVATE_KEY_PATH` to the encrypted key file in a short-lived shell, then read the password into that shell without echo or history. Use the official Tauri signer on the original raw files. This covers the custom AppImage and the manual DEB as well as both Windows installers. For example, in Bash with tracing disabled:

   ```bash
   export TAURI_SIGNING_PRIVATE_KEY_PATH=/secure/offline/amv-updater.key
   read -rs -p 'Updater key password: ' TAURI_SIGNING_PRIVATE_KEY_PASSWORD
   printf '\n'
   export TAURI_SIGNING_PRIVATE_KEY_PASSWORD
   version=0.2.3
   for suffix in x64-setup.exe x64_en-US.msi amd64.AppImage amd64.deb; do
     npm run tauri -- signer sign --app-version "$version" "stage/amv-studio-ai_${version}_${suffix}" || break
   done
   unset TAURI_SIGNING_PRIVATE_KEY_PATH TAURI_SIGNING_PRIVATE_KEY_PASSWORD
   ```

4. Transfer only the four files and their `.sig` files back. With `minisign` installed, run `node scripts/prepare-alpha-updater.mjs checksums v0.2.3-alpha.1 stage stage`. The script checks the expected package formats, verifies all four signatures with the bundled key, checks the authenticated version in each trusted comment, and writes `SHA256SUMS.txt`. Compare the artifact hashes with the qualified builds. Retain checksums for accompanying notices as well, using a separate checksum file if adding them to the upload. Prepare two plain-text notes files with headings for features, fixes, performance and security whenever those sections have entries. Keep the notes consistent with the identified build.

### Publish the assets, then move the channel

1. Create a draft prerelease for the reviewed source tag on the public repository. Attach the four validated installers, their four `.sig` files, `SHA256SUMS.txt` and required notices. Publish the release as a prerelease with **Latest** disabled. Keep versioned releases and their assets immutable after validation.
2. From a separate empty directory, re-download every asset, including the notices and their checksums, from the **public** versioned release. Confirm the release is reachable without an account. Compare each file with its offline copy. For 0.2.3, the eleven files include `SHA256SUMS.txt`, `THIRD-PARTY-NOTICES.zip` and `SHA256-NOTICES.txt`. From the reviewed version checkout, run `node scripts/prepare-alpha-updater.mjs manifest v0.2.3-alpha.1 downloaded feed notes.en.txt notes.fr.txt`. The script verifies the downloaded assets again and creates `feed/alpha.json` only if all four signatures and hashes match. Archive the resulting manifest with the qualification record.
3. On first setup, create the dedicated GitHub prerelease at tag `updater-alpha`, with **Latest** disabled. Only after step 2 succeeds, upload `feed/alpha.json` there. For later versions, check that the new numeric version is greater than the current channel version, and replace only `alpha.json` on that prerelease. A transient missing feed during asset replacement is safe. Confirm the anonymously downloaded channel manifest equals the validated local file and test “Check for updates” in the previously qualified build. For an incident, remove the pointer if necessary and issue a new higher signed version. Clients reject a lower version.

[Tauri updater configuration](https://v2.tauri.app/plugin/updater/) · [Updater release history](https://v2.tauri.app/release/updater/)

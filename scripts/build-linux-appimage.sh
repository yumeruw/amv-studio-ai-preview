#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 3 ]] || [[ $(dpkg-deb -f "$1" Architecture) != amd64 ]]; then
  printf 'Usage: %s <amd64 .deb> <output AppImage> <matching unbundled Tauri binary>\n' "$0" >&2
  exit 1
fi

deb=$(realpath "$1")
output=$(realpath -m "$2")
unbundled=$(realpath "$3")
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cd "$work"

curl --fail --silent --show-error --location --output appimagetool \
  https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-x86_64.AppImage
curl --fail --silent --show-error --location --output runtime \
  https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64
sha256sum --check <<'DIGESTS'
ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0  appimagetool
2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d  runtime
DIGESTS

# Both formats use the same validated application payload and system libraries.
dpkg-deb --extract "$deb" AppDir
# Tauri chooses its installer from this marker, which the bundler set to DEB for the source package.
# Retag only the AppImage copy. Otherwise the official updater would try to run dpkg on an AppImage.
node --input-type=module - AppDir/usr/bin/amv-studio-ai "$unbundled" <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs';
const binary = process.argv[2];
const bytes = readFileSync(binary);
const original = readFileSync(process.argv[3]);
const marker = Buffer.from('__TAURI_BUNDLE_TYPE_VAR_UNK');
const deb = Buffer.from('__TAURI_BUNDLE_TYPE_VAR_DEB');
const appimage = Buffer.from('__TAURI_BUNDLE_TYPE_VAR_APP');
const offset = original.indexOf(marker);
if (offset < 0 || original.indexOf(marker, offset + marker.length) !== -1) {
  throw new Error('Expected exactly one unpatched Tauri bundle marker.');
}
deb.copy(original, offset);
if (!original.equals(bytes)) throw new Error('The DEB does not contain the matching executable patched by Tauri.');
appimage.copy(bytes, offset);
writeFileSync(binary, bytes);
NODE
ln -s usr/share/applications/amv-studio-ai.desktop AppDir/amv-studio-ai.desktop
ln -s usr/share/icons/hicolor/128x128/apps/amv-studio-ai.png AppDir/amv-studio-ai.png
ln -s amv-studio-ai.png AppDir/.DirIcon
cat > AppDir/AppRun <<'APP'
#!/bin/sh
set -eu
appdir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec "$appdir/usr/bin/amv-studio-ai" "$@"
APP
chmod +x appimagetool AppDir/AppRun
mkdir -p "$(dirname -- "$output")"
ARCH=x86_64 APPIMAGE_EXTRACT_AND_RUN=1 ./appimagetool --no-appstream --runtime-file runtime AppDir "$output"

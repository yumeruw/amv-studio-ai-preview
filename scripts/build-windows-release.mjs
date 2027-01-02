import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkReleaseFile } from './check-release-paths.mjs';

const root = resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
if (args.length > 1 || (args.length && !['--no-bundle', '--with-portable'].includes(args[0]))) {
  throw new Error('Usage: node scripts/build-windows-release.mjs [--no-bundle | --with-portable]');
}
const home = homedir();
const cargoHome = resolve(process.env.CARGO_HOME ?? join(home, '.cargo'));
const target = resolve(process.env.CARGO_TARGET_DIR ?? join(root, 'src-tauri', 'target'));
const remaps = [[home, '/build/home'], [cargoHome, '/build/cargo'], [root, '/build/amv-studio-ai']];
const flags = remaps.flatMap(([path, replacement]) =>
  [...new Set([path, path.replaceAll('\\', '/')])].map((prefix) => `--remap-path-prefix=${prefix}=${replacement}`),
);
flags.push('-Clink-arg=/PDBALTPATH:%_PDB%');

const cli = join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
const env = { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') };
execFileSync(process.execPath, [cli, 'build', '--no-bundle', '--', '--locked'], {
  cwd: root, env, stdio: 'inherit',
});

const executable = join(target, 'release', 'amv-studio-ai.exe');
checkReleaseFile(executable);

if (args[0] !== '--no-bundle') {
  // Bundling twice from a previously stamped EXE can give both installers
  // the same updater type. Tauri only emits a warning in that case.
  const unstamped = readFileSync(executable);
  if (!unstamped.includes('__TAURI_BUNDLE_TYPE_VAR_UNK')) {
    throw new Error('Expected an unstamped Tauri executable. Rebuild with a fresh Cargo target directory.');
  }
  execFileSync(process.execPath, [cli, 'bundle', '--bundles', 'nsis,msi'], {
    cwd: root, env, stdio: 'inherit',
  });
  // Tauri may update its installer marker in the binary during bundling.
  checkReleaseFile(executable);
  for (const [kind, suffix] of [['nsis', '-setup.exe'], ['msi', '.msi']]) {
    const directory = join(target, 'release', 'bundle', kind);
    const installers = readdirSync(directory).filter(name => name.endsWith(suffix));
    if (installers.length !== 1) throw new Error('Expected exactly one installer for ' + kind);
    const installer = join(directory, installers[0]);
    if (kind === 'msi') useMachineInstallDirectory(installer);
    checkReleaseFile(installer);
  }
  // An independent link can change the PE timestamp and PDB identifier.
  // Save the exact input of both packagers, before either marker was set.
  if (args[0] === '--with-portable') {
    const directory = join(target, 'release', 'portable');
    const portable = join(directory, 'amv-studio-ai.exe');
    mkdirSync(directory, { recursive: true });
    writeFileSync(portable, unstamped);
    checkReleaseFile(portable);
    console.log('Portable executable:', portable);
  }
}

// WiX also searches HKCU for the old NSIS path, even after its removal.
// Keep machine-wide MSI upgrade paths and the separate WebView2 searches.
// This transaction must precede Authenticode and updater signing.
function useMachineInstallDirectory(file) {
  const command = `
    $ErrorActionPreference = 'Stop'
    # Node can inherit module paths for PowerShell 7 from the parent shell.
    $env:PSModulePath = Join-Path $PSHOME 'Modules'
    $path = $env:AMV_RELEASE_MSI
    if ((Get-AuthenticodeSignature -LiteralPath $path).Status -ne 'NotSigned') {
      throw 'Expected an unsigned MSI before signing'
    }
    $installer = New-Object -ComObject WindowsInstaller.Installer
    $db = $installer.OpenDatabase($path, 1)
    function Get-InstallSearches {
      $view = $db.OpenView("SELECT Signature_ FROM AppSearch WHERE Property = 'INSTALLDIR'")
      $null = $view.Execute()
      while ($row = $view.Fetch()) { $row.StringData(1) }
      $null = $view.Close()
    }
    $machine = @('PrevInstallDirPerMachine', 'PrevInstallDirPerMachine32')
    $user = @('PrevInstallDirNoName', 'PrevInstallDirWithName')
    if (Compare-Object ($machine + $user) @(Get-InstallSearches)) {
      throw 'Unexpected WiX install directory searches'
    }
    foreach ($id in ($machine + $user)) {
      $view = $db.OpenView("SELECT Root FROM RegLocator WHERE Signature_ = '$id'")
      $null = $view.Execute()
      $expected = if ($user -contains $id) { 1 } else { 2 }
      if ($view.Fetch().IntegerData(1) -ne $expected) { throw 'Unexpected registry root' }
      $null = $view.Close()
    }
    foreach ($id in $user) {
      $view = $db.OpenView("DELETE FROM AppSearch WHERE Property = 'INSTALLDIR' AND Signature_ = '$id'")
      $null = $view.Execute()
      $null = $view.Close()
    }
    if (Compare-Object $machine @(Get-InstallSearches)) { throw 'MSI directory check failed' }
    $db.Commit()
  `;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    windowsHide: true, stdio: 'inherit', env: { ...process.env, AMV_RELEASE_MSI: file },
  });
}

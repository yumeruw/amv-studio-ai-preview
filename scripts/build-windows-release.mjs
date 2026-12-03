import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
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

const executable = readFileSync(join(target, 'release', 'amv-studio-ai.exe'));
const paths = [root, home, cargoHome].map((path) => path.replaceAll('\\', '/').toLowerCase());
for (const contents of [executable.toString('latin1'), executable.toString('utf16le'), executable.subarray(1).toString('utf16le')]) {
  const normalized = contents.replaceAll('\\', '/').toLowerCase();
  if (paths.some((path) => normalized.includes(path + '/')) || /[a-z]:\/users\/[^/\0\r\n]+\//i.test(normalized)) {
    throw new Error('The Windows executable contains an absolute profile or build path.');
  }
}

execFileSync(process.execPath, [cli, 'bundle', '--bundles', 'nsis,msi'], {
  cwd: root, env, stdio: 'inherit',
});

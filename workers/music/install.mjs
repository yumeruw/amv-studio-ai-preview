// Provision the private runtime used by a local build or an installer.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [appData, mode] = process.argv.slice(2);
if (!appData || (mode && mode !== '--visual')) {
  throw new Error('Usage: node workers/music/install.mjs <app_local_data_dir> [--visual]');
}
const root = resolve(appData, 'music-python');
const venv = join(root, 'venv');
const here = dirname(fileURLToPath(import.meta.url));
const pythonPath = (environment) => join(environment, process.platform === 'win32' ? 'Scripts/pythonw.exe' : 'bin/python');

if (mode === '--visual') {
  const python = pythonPath(venv);
  if (!existsSync(python)) throw new Error('Installe d’abord le pack Python musical.');
  run(python, ['-I', '-c', "import numpy; assert numpy.__version__ == '2.2.6'"]);
  run('uv', ['pip', 'install', '--require-hashes', '--only-binary', ':all:', '--no-deps',
    '--python', python, '-r', join(here, '../visual/requirements.lock')]);
  run(python, ['-I', '-c', "import cv2; assert cv2.__version__ == '4.11.0'"]);
  process.exit(0);
}
if (existsSync(venv)) throw new Error('An environment already exists. Close AMV and remove it before installing another version.');
const staged = join(root, 'venv.installing');
mkdirSync(root, { recursive: true });
mkdirSync(staged);

function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit', windowsHide: true });
  if (result.error || result.status !== 0) throw result.error ?? new Error(`${command} a échoué (${result.status})`);
}

try {
  run('uv', ['venv', '--managed-python', '--relocatable', '--python', '3.10.22', staged]);
  const python = pythonPath(staged);
  const lock = join(here, 'requirements.lock');
  run('uv', ['pip', 'sync', '--require-hashes', '--only-binary', ':all:', '--python', python, lock]);
  run(python, ['-I', '-c', "import librosa; assert librosa.__version__ == '0.11.0'"]);
  renameSync(staged, venv);
} catch (error) {
  rmSync(staged, { recursive: true, force: true });
  throw error;
}

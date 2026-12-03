import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const config = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8'));
if (!config.app?.windows?.length || config.app.windows.some((window) => window.devtools !== false)) {
  throw new Error('Production windows must explicitly disable native DevTools.');
}

const features = execFileSync('cargo', [
  'tree', '--locked', '--manifest-path', 'src-tauri/Cargo.toml',
  '--edges', 'features,no-dev', '--prefix', 'none',
], { encoding: 'utf8' });
if (/^(?:tauri[\w-]*|wry) feature "devtools"/m.test(features)) {
  throw new Error('A production dependency enables the DevTools feature.');
}

console.log('Native DevTools are disabled and their Cargo features are absent.');

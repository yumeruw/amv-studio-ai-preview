import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';

const config = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8'));
if (!config.app?.windows?.length || config.app.windows.some((window) => window.devtools !== false)) {
  throw new Error('Production windows must explicitly disable native DevTools.');
}
if (config.app.security?.assetProtocol?.enable) {
  throw new Error('Production windows must use the revocable media server.');
}

const updater = config.plugins?.updater;
if (updater?.requireSignedVersion !== true || updater.allowDowngrades || updater.endpoints?.length
  || updater.dangerousInsecureTransportProtocol || updater.dangerousAcceptInvalidCerts
  || updater.dangerousAcceptInvalidHostnames) {
  throw new Error('The updater must bind signed versions and use only its Rust release endpoint policy.');
}
const capabilities = 'src-tauri/capabilities/';
for (const name of readdirSync(capabilities).filter((file) => file.endsWith('.json'))) {
  const { permissions = [] } = JSON.parse(readFileSync(capabilities + name, 'utf8'));
  if (permissions.some((permission) => (typeof permission === 'string' ? permission : permission.identifier)?.startsWith('updater:'))) {
    throw new Error(`The Tauri updater plugin must remain Rust-only (${name}).`);
  }
}

const features = execFileSync('cargo', [
  'tree', '--locked', '--manifest-path', 'src-tauri/Cargo.toml',
  '--edges', 'features,no-dev', '--prefix', 'none',
], { encoding: 'utf8' });
if (/^(?:tauri[\w-]*|wry) feature "devtools"/m.test(features)) {
  throw new Error('A production dependency enables the DevTools feature.');
}
if (/^tauri feature "protocol-asset"/m.test(features)) {
  throw new Error('A production dependency enables the asset protocol and its dialog grants.');
}

console.log('Production DevTools, asset protocol and updater capability checks passed.');

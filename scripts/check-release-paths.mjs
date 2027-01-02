import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const normalize = text => text.replace(/\\+/g, '/').toLowerCase();

export function hasLocalPath(bytes, roots, { source = false } = {}) {
  const paths = roots.filter(Boolean).map(path => normalize(path).replace(/\/+$/, '') + '/');
  // Strings in resources can start at odd byte offsets.
  for (const [encoding, offset] of [['utf8', 0], ['utf16le', 0], ['utf16le', 1]]) {
    const text = normalize(bytes.toString(encoding, offset));
    if (paths.some(prefix => text.includes(prefix)) || /[a-z]:\/users\/[^/\0\r\n]+\//.test(text)) return true;
    if (!source && /(?:^|[\0\s"'=])\/(?:home|users)\/[^/\0\r\n]{1,128}\//.test(text)) return true;
  }
  return false;
}

export function checkReleaseFile(file) {
  const roots = [resolve(import.meta.dirname, '..'), homedir(), process.env.CARGO_HOME, process.env.RUSTUP_HOME];
  if (hasLocalPath(readFileSync(file), roots)) {
    throw new Error('Release blocked. A local profile or build path was found.');
  }
  console.log('Local path check passed.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3) throw new Error('Usage: node scripts/check-release-paths.mjs FILE');
  checkReleaseFile(process.argv[2]);
}

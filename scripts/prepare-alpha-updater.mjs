import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, openSync, readFileSync, readSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [mode, tag, assetDir, outputDir, notesEn, notesFr] = process.argv.slice(2);
const [, version, iteration] = tag?.match(/^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))-alpha\.([1-9]\d*)$/) ?? [];
if (!version || Number(iteration) > 0xffff_ffff || !assetDir || !outputDir || !['checksums', 'manifest'].includes(mode)) {
  throw new Error('Usage: node scripts/prepare-alpha-updater.mjs <checksums|manifest> <alpha-tag> <asset-dir> <output-dir> [notes-en.txt notes-fr.txt]');
}

const root = resolve(import.meta.dirname, '..');
execFileSync(process.execPath, ['.github/scripts/validate-release-version.mjs'], {
  cwd: root, env: { ...process.env, RELEASE_TAG: tag, RELEASE_CHANNEL: 'alpha' }, stdio: 'inherit',
});

const config = JSON.parse(readFileSync(join(root, 'src-tauri/tauri.conf.json'), 'utf8'));
const key = config.plugins?.updater?.pubkey?.trim();
if (!key || !config.plugins.updater.requireSignedVersion) {
  throw new Error('The reviewed build must embed its release public key and requireSignedVersion.');
}

const formats = new Map([
  ['windows-x86_64-nsis', { suffix: 'x64-setup.exe', magic: Buffer.from('MZ') }],
  ['windows-x86_64-msi', { suffix: 'x64_en-US.msi', magic: Buffer.from('d0cf11e0a1b11ae1', 'hex') }],
  ['linux-x86_64-appimage', { suffix: 'amd64.AppImage', magic: Buffer.from('7f454c460201', 'hex') }],
  ['linux-x86_64-deb', { suffix: 'amd64.deb', magic: Buffer.from('!<arch>\ndebian-binary') }],
]);
const platforms = {};
const sums = [];
const temporary = mkdtempSync(join(tmpdir(), 'amv-updater-verify-'));

function fromTauriBase64(value) {
  const contents = Buffer.from(value, 'base64');
  if (!contents.length || contents.toString('base64') !== value) {
    throw new Error('Expected canonical base64 from the Tauri signer.');
  }
  return contents;
}

function verifyPackageFormat(path, platform, magic) {
  const file = openSync(path, 'r');
  const header = Buffer.alloc(Math.max(20, magic.length));
  try {
    const length = readSync(file, header, 0, header.length, 0);
    const expectedMagic = length >= magic.length && header.subarray(0, magic.length).equals(magic);
    const isAppImage = platform === 'linux-x86_64-appimage';
    const appImageX64 = length === header.length && header.subarray(8, 11).equals(Buffer.from('414902', 'hex'))
      && header.readUInt16LE(18) === 0x3e;
    if (!expectedMagic || (isAppImage && !appImageX64)) {
      throw new Error(`The package for ${platform} has an incompatible format: ${path}`);
    }
  } finally {
    closeSync(file);
  }
}

try {
  const publicKeyPath = join(temporary, 'publickey');
  const decodedSignaturePath = join(temporary, 'signature');
  writeFileSync(publicKeyPath, fromTauriBase64(key));
  for (const [platform, { suffix, magic }] of formats) {
    const name = `amv-studio-ai_${version}_${suffix}`;
    const artifactPath = resolve(assetDir, name);
    verifyPackageFormat(artifactPath, platform, magic);
    const signaturePath = `${artifactPath}.sig`;
    const signature = readFileSync(signaturePath, 'utf8').trim();
    const decodedSignature = fromTauriBase64(signature);
    writeFileSync(decodedSignaturePath, decodedSignature);
    execFileSync('minisign', ['-V', '-m', artifactPath, '-p', publicKeyPath, '-x', decodedSignaturePath, '-q'], { stdio: 'inherit' });
    const comment = decodedSignature.toString('utf8').split(/\r?\n/)[2];
    const signedVersions = comment?.startsWith('trusted comment: ')
      ? comment.slice('trusted comment: '.length).split('\t').filter((part) => part.startsWith('version:')) : [];
    if (signedVersions.length !== 1 || signedVersions[0] !== `version:${version}`) {
      throw new Error(`The trusted comment in ${name}.sig must bind version ${version}.`);
    }
    for (const file of [artifactPath, signaturePath]) {
      const digest = createHash('sha256');
      for await (const chunk of createReadStream(file)) digest.update(chunk);
      sums.push(`${digest.digest('hex')}  ${file === artifactPath ? name : `${name}.sig`}\n`);
    }
    platforms[platform] = { signature, url: `https://github.com/yumeruw/amv-studio-ai-preview/releases/download/${tag}/${name}` };
  }
} finally {
  rmSync(temporary, { recursive: true });
}

mkdirSync(outputDir, { recursive: true });
if (mode === 'checksums') {
  writeFileSync(join(outputDir, 'SHA256SUMS.txt'), sums.join(''), { flag: 'wx' });
} else {
  if (readFileSync(join(assetDir, 'SHA256SUMS.txt'), 'utf8') !== sums.join('')) {
    throw new Error('The re-downloaded files do not match SHA256SUMS.txt.');
  }
  const text = (path) => {
    const value = readFileSync(path, 'utf8').trim();
    if (!value || Array.from(value).length > 24_000) throw new Error('Release notes must contain 1–24,000 characters per language.');
    return value;
  };
  if (!notesEn || !notesFr) throw new Error('Both English and French release notes are required.');
  const manifest = { version, notes: text(notesEn), notes_fr: text(notesFr), platforms };
  writeFileSync(join(outputDir, 'alpha.json'), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
}

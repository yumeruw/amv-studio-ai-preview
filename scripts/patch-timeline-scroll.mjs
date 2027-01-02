import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

// Exact npm distribution of @xzdarcy/react-timeline-editor 1.0.0 and our patched copy.
const originalHash = '018efa565e4e8a07138cd2ab2a189ab3843ec786e5b414a1599194e384c0bde0';
const patchedHash = '22b2fbf26c7ab1909bd217b0da4b55377873bf2d935fa41a6b1332d9a714fd05';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const root = await realpath(fileURLToPath(new URL('../', import.meta.url)));
const bundlePath = resolve(root, 'node_modules/@xzdarcy/react-timeline-editor/dist/index.es.js');
const stat = await lstat(bundlePath);
if (!stat.isFile() || stat.nlink !== 1 || await realpath(bundlePath) !== bundlePath) {
  throw new Error('Expected a local, unlinked copy of the timeline bundle.');
}
const bytes = await readFile(bundlePath);
const hash = digest(bytes);
if (hash === patchedHash) process.exit(0);
if (hash !== originalHash) throw new Error('Unexpected timeline bundle. Check the locked package before updating the scroll patch.');
const bundle = bytes.toString('utf8');
const original = '(V.current?.state?.scrollLeft ?? 0) + F > ie * (b - 1) + C - pe || V.current && V.current.setState({ scrollLeft: Math.max(V.current.state.scrollLeft + F, 0) });';
const corrected = [
  'const grid = I.current?.querySelector(".ReactVirtualized__Grid");',
  'if (!V.current || !grid) return;',
  'const maxScrollLeft = Math.max(0, grid.scrollWidth - grid.clientWidth);',
  'V.current.setState({ scrollLeft: Math.max(0, Math.min(maxScrollLeft, V.current.state.scrollLeft + F)) });',
].join(' ');

const occurrences = bundle.split(original).length - 1;
if (occurrences !== 1) {
  throw new Error(`Le code de défilement attendu a changé (occurrences trouvées : ${occurrences}). Le correctif n'a pas été appliqué.`);
}
const patched = bundle.replace(original, corrected);
if (digest(patched) !== patchedHash) throw new Error('Unexpected timeline patch result.');
await writeFile(bundlePath, patched, 'utf8');

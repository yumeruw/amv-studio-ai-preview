import { readFile, writeFile } from 'node:fs/promises';

const packageUrl = new URL('../node_modules/@xzdarcy/react-timeline-editor/package.json', import.meta.url);
const packageInfo = JSON.parse(await readFile(packageUrl, 'utf8'));
if (packageInfo.name !== '@xzdarcy/react-timeline-editor' || packageInfo.version !== '1.0.0') {
  throw new Error(`Correctif de défilement prévu pour @xzdarcy/react-timeline-editor 1.0.0, version trouvée : ${packageInfo.version ?? 'inconnue'}.`);
}

const bundleUrl = new URL('../node_modules/@xzdarcy/react-timeline-editor/dist/index.es.js', import.meta.url);
const bundle = await readFile(bundleUrl, 'utf8');
const original = '(V.current?.state?.scrollLeft ?? 0) + F > ie * (b - 1) + C - pe || V.current && V.current.setState({ scrollLeft: Math.max(V.current.state.scrollLeft + F, 0) });';
const corrected = [
  'const grid = I.current?.querySelector(".ReactVirtualized__Grid");',
  'if (!V.current || !grid) return;',
  'const maxScrollLeft = Math.max(0, grid.scrollWidth - grid.clientWidth);',
  'V.current.setState({ scrollLeft: Math.max(0, Math.min(maxScrollLeft, V.current.state.scrollLeft + F)) });',
].join(' ');

if (bundle.includes(corrected)) process.exit(0);
const occurrences = bundle.split(original).length - 1;
if (occurrences !== 1) {
  throw new Error(`Le code de défilement attendu a changé (occurrences trouvées : ${occurrences}). Le correctif n'a pas été appliqué.`);
}
await writeFile(bundleUrl, bundle.replace(original, corrected), 'utf8');

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { catalogueSourcesRequiringConsent, indexedAgentSources, toggleStudioSources } from '../../node_modules/.cache/amv-ui-tests/studioSourceSelection.js';

test('Studio requests consent for selected catalogue entries regardless of Windows path spelling', () => {
  const pending = String.raw`\\?\C:\Library\selected.mp4`;
  const library = [
    { source: pending, status: 'ready', authorized: false },
    { source: 'C:/Library/already.mp4', status: 'ready', authorized: true },
    { source: 'C:/Library/unselected.mp4', status: 'ready', authorized: false },
    { source: 'C:/Library/missing.mp4', status: 'missing', authorized: false },
  ];
  assert.deepEqual(catalogueSourcesRequiringConsent([
    'C:/Library/selected.mp4', 'C:/Library/already.mp4', 'C:/Library/missing.mp4',
  ], library), [pending]);
});

test('Studio searches selected files while Montage includes ready indexes in project folders', () => {
  const selected = 'C:/library/selected/entry.mp4';
  const sibling = 'C:/library/selected/other.mp4';
  const imported = 'C:/library/imported/entry.mp4';
  const importedSibling = 'C:/library/imported/other.mp4';
  const unrelated = 'C:/library/unrelated/entry.mp4';
  const stale = 'C:/library/selected/stale.mp4';
  const library = [selected, sibling, imported, importedSibling, unrelated, stale]
    .map((source) => ({ source, status: source === stale ? 'stale' : 'ready' }));
  const media = [{ path: imported, media_type: 'video', missing: false }];

  assert.deepEqual(indexedAgentSources([selected], media, library, 'studio').map(({ source }) => source), [selected]);
  assert.deepEqual(indexedAgentSources([selected], media, library, 'montage').map(({ source }) => source),
    [selected, sibling, imported, importedSibling]);
});

test('group selection handles a large library, stays unique, and can be reversed', () => {
  const sources = Array.from({ length: 990 }, (_, index) => `C:/library/Episode ${index + 1}.mp4`);
  const selected = toggleStudioSources([], sources, true);

  assert.equal(selected.length, 990);
  assert.deepEqual(toggleStudioSources(selected, sources, true), selected);
  assert.deepEqual(toggleStudioSources(selected, sources, false), []);
});

test('individual and group selection preserve unrelated sources', () => {
  const current = ['episode-1.mp4', 'episode-3.mp4'];
  const selected = toggleStudioSources(current, ['episode-2.mp4'], true);

  assert.deepEqual(selected, ['episode-1.mp4', 'episode-3.mp4', 'episode-2.mp4']);
  assert.deepEqual(toggleStudioSources(selected, ['episode-1.mp4', 'episode-2.mp4'], false), ['episode-3.mp4']);
});

test('the Studio source picker keeps group selection outside the disclosure control and catches local render errors', async () => {
  const source = await readFile(new URL('../../src/AnalysisWorkspace.tsx', import.meta.url), 'utf8');
  assert.match(source, /<StudioErrorBoundary[\s\S]*?<AutomaticWorkspace/);
  assert.match(source, /studio-source-group-toggle/);
  assert.doesNotMatch(source, /event\.currentTarget\.open/);
  assert.doesNotMatch(source, /<details key=\{folder\}/);
});

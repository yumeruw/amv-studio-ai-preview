import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { filterAndSortMedia, groupMediaByVirtualFolders, readMediaLibraryPreferences, writeMediaLibraryPreferences } from '../../node_modules/.cache/amv-ui-tests/mediaLibrary.js';

const media = (name, media_type = 'video', id = name) => ({ id, name, path: `C:/library/${name}`, media_type, missing: false });

test('media filtering supports type, timeline usage, instant name/path search, and natural order at library scale', () => {
  const items = [media('Episode 10.mp4'), media('Episode 2.mp4'), media('Opening.wav', 'audio'), media('poster.png', 'image')];
  const used = new Set(['Episode 2.mp4']);
  assert.deepEqual(filterAndSortMedia(items, { query: '', type: 'all', usage: 'all', usedMediaIds: used }).map(({ name }) => name), ['Episode 2.mp4', 'Episode 10.mp4', 'Opening.wav', 'poster.png']);
  assert.deepEqual(filterAndSortMedia(items, { query: 'episode 1', type: 'video', usage: 'all', usedMediaIds: used }).map(({ name }) => name), ['Episode 10.mp4']);
  assert.deepEqual(filterAndSortMedia(items, { query: '', type: 'all', usage: 'used', usedMediaIds: used }).map(({ name }) => name), ['Episode 2.mp4']);
  const large = Array.from({ length: 1000 }, (_, index) => media(`Episode ${index + 1}.mp4`, 'video', String(index)));
  assert.equal(filterAndSortMedia(large, { query: 'episode 1000', type: 'video', usage: 'all', usedMediaIds: new Set() }).length, 1);
  for (const count of [100, 1000]) {
    const sample = large.slice(0, count);
    const grouped = groupMediaByVirtualFolders(sample, ['Sélection'], Object.fromEntries(sample.filter((_, index) => index % 2 === 0).map(({ id }) => [id, 'Sélection'])));
    assert.equal(grouped.reduce((total, group) => total + group.items.length, 0), count);
  }
});

test('media-library display preferences are project-scoped, clamped, and tolerate unavailable storage', () => {
  const values = new Map();
  globalThis.localStorage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  writeMediaLibraryPreferences('project-a', { view: 'list', typeFilter: 'audio', usageFilter: 'unused', thumbnailScale: 130 });
  assert.deepEqual(readMediaLibraryPreferences('project-a'), { view: 'list', typeFilter: 'audio', usageFilter: 'unused', thumbnailScale: 130, virtualFolders: [], folderByMediaId: {}, collapsedFolders: [] });
  assert.equal(readMediaLibraryPreferences('project-b').view, 'grid');
  globalThis.localStorage = { getItem: () => { throw new Error('storage blocked'); }, setItem: () => { throw new Error('storage blocked'); } };
  assert.equal(readMediaLibraryPreferences('private').view, 'grid');
  assert.doesNotThrow(() => writeMediaLibraryPreferences('private', { view: 'grid', typeFilter: 'all', usageFilter: 'all', thumbnailScale: 100 }));
});

test('virtual folders group selected media without rewriting their source paths', () => {
  const original = media('Scene 2.mp4', 'video', 'scene-2');
  const groups = groupMediaByVirtualFolders([original, media('Scene 10.mp4', 'video', 'scene-10')], ['Favoris'], { 'scene-2': 'Favoris' });
  assert.deepEqual(groups.map(({ name, items }) => [name, items.map(({ id }) => id)]), [['Médias du projet', ['scene-10']], ['Favoris', ['scene-2']]]);
  assert.equal(original.path, 'C:/library/Scene 2.mp4');
});

test('grid rows reserve thumbnail space and the media pane keeps its own scroll area', async () => {
  const css = await readFile(new URL('../../src/EditorScreen.css', import.meta.url), 'utf8');
  const screen = await readFile(new URL('../../src/EditorScreen.tsx', import.meta.url), 'utf8');
  assert.match(css, /\.media-list\.media-grid\s*\{[^}]*grid-auto-rows:\s*max-content/s);
  assert.match(css, /\.media-thumbnail-grid\s*\{[^}]*height:\s*var\(--media-thumbnail-height/s);
  assert.match(css, /\.media-list\s*\{[^}]*overflow-y:\s*auto/s);
  assert.match(screen, /visibleMediaGroups\.map\(\(group\) =>/);
  assert.match(screen, /group\.items\.map\(\(item\) =>/);
  assert.match(screen, /aria-label=\{ui\('searchMediaLabel'\)\}/);
});

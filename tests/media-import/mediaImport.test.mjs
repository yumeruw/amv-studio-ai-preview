import assert from 'node:assert/strict';
import test from 'node:test';
import { isMediaImportOnlyAppend, normalizeMediaPath, planMediaImport } from '../../node_modules/.cache/amv-media-tests/mediaImport.js';

const media = (id, path, media_type = 'image') => ({
  id, path, name: path.split(/[\\/]/).pop(), media_type, missing: false,
});

const project = {
  id: 'project-1', name: 'Test', resolution: '1080p', fps: 30,
  created_at: 1, modified_at: 2, schema_version: 2,
  media: [media('existing', 'C:\\Media\\existing.png')],
  timeline: { tracks: [] },
};

test('planMediaImport appends new media and rejects path duplicates case-insensitively', () => {
  const incoming = [
    media('duplicate', 'c:/media/EXISTING.PNG'),
    media('new-video', 'D:\\Media\\clip.mp4', 'video'),
    media('new-audio', 'D:\\Media\\song.wav', 'audio'),
  ];
  const result = planMediaImport(project, incoming);

  assert.equal(result.importedCount, 2);
  assert.equal(result.duplicateCount, 1);
  assert.deepEqual(result.document.media.map((item) => item.id), ['existing', 'new-video', 'new-audio']);
  assert.equal(result.document.timeline, project.timeline);
  assert.equal(isMediaImportOnlyAppend(project, result.document), true);
});

test('media import keeps case-distinct POSIX paths separate', () => {
  const posixProject = {
    ...project,
    media: [media('upper', '/home/editor-test/Media/Clip.png')],
  };
  const result = planMediaImport(posixProject, [
    media('lower', '/home/editor-test/Media/clip.png'),
  ]);

  assert.equal(result.importedCount, 1);
  assert.equal(result.duplicateCount, 0);
  assert.deepEqual(result.document.media.map((item) => item.id), ['upper', 'lower']);
});

test('the Studio reuses imported Windows sources returned by Rust in extended form', () => {
  const original = media('video', 'C:\\Media\\episode.mp4', 'video');
  const previous = { ...project, media: [original] };
  const canonical = media('canonical', '\\\\?\\C:\\Media\\episode.mp4', 'video');
  assert.equal(planMediaImport(previous, [canonical]).document, previous);
  assert.equal(normalizeMediaPath('\\\\?\\UNC\\Share\\Media\\clip.mp4'), normalizeMediaPath('\\\\Share\\Media\\clip.mp4'));
});

test('media import validation rejects updates that also mutate project or timeline data', () => {
  const next = planMediaImport(project, [media('new', 'D:\\Media\\new.png')]).document;
  assert.equal(isMediaImportOnlyAppend(project, { ...next, name: 'Other project' }), false);
  assert.equal(isMediaImportOnlyAppend(project, { ...next, timeline: { tracks: [] } }), false);
  assert.equal(isMediaImportOnlyAppend(project, { ...next, media: [media('replacement', 'D:\\Media\\x.png'), ...next.media.slice(1)] }), false);
});

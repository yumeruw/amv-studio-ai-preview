import assert from 'node:assert/strict';
import test from 'node:test';
import { markMontageSourceNotReady, markMontageSourceReady, shouldRearmPlaybackGate } from '../../node_modules/.cache/amv-preview-tests/montageReadiness.js';

test('switching original and proxy rearms readiness for the new source', () => {
  const original = 'clip:video:original.mp4';
  const proxy = 'clip:video:proxy.mp4';
  const previous = { playing: true, seekRevision: 1, activePlaybackKey: original };
  const next = { playing: true, seekRevision: 2, activePlaybackKey: proxy };
  assert.equal(shouldRearmPlaybackGate(previous, next), true);
  const ready = markMontageSourceReady([], original);
  assert.equal(ready.includes(proxy), false);
  assert.equal(markMontageSourceReady(ready, proxy).includes(proxy), true);
  assert.equal(shouldRearmPlaybackGate(next, { ...previous, seekRevision: 3 }), true);
});

test('remounting the same clip removes the old instance readiness until the new element is ready', () => {
  const key = 'clip-1:video:/media/source.mp4';
  const oldReady = markMontageSourceReady([], key);
  const remounted = markMontageSourceNotReady(oldReady, key);
  assert.deepEqual(remounted, []);
  assert.deepEqual(markMontageSourceReady(remounted, key), [key]);
});

test('image sources participate in readiness and an errored source can release the playback gate', () => {
  const required = ['video-1:video:/media/a.mp4', 'image-1:image:/media/still.png'];
  let ready = markMontageSourceReady([], required[0]);
  assert.equal(required.every((key) => ready.includes(key)), false);
  ready = markMontageSourceReady(ready, required[1]);
  assert.equal(required.every((key) => ready.includes(key)), true);
  ready = markMontageSourceNotReady(ready, required[1]);
  ready = markMontageSourceReady(ready, required[1]); // decode/load error is reported but does not block forever
  assert.equal(required.every((key) => ready.includes(key)), true);
});

test('rapid active-clip changes do not re-arm the playback gate during continuous playback', () => {
  assert.equal(shouldRearmPlaybackGate(
    { playing: true, seekRevision: 4, activePlaybackKey: 'image-a:image:/media/a.png' },
    { playing: true, seekRevision: 4, activePlaybackKey: 'image-b:image:/media/b.png' },
  ), false);
});

test('play start, pause and an explicit seek still prepare the active sources', () => {
  const initial = { playing: true, seekRevision: 0, activePlaybackKey: 'image-a:image:/media/a.png' };
  assert.equal(shouldRearmPlaybackGate(null, initial), true);
  assert.equal(shouldRearmPlaybackGate(
    { playing: false, seekRevision: 0, activePlaybackKey: '' },
    initial,
  ), true);
  assert.equal(shouldRearmPlaybackGate(initial, { ...initial, seekRevision: 1 }), true);
  assert.equal(shouldRearmPlaybackGate(initial, { ...initial, playing: false }), true);
});

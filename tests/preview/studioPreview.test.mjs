import assert from 'node:assert/strict';
import test from 'node:test';
import { startStudioPreview } from '../../node_modules/.cache/amv-preview-tests/studioPreview.js';
import { createStudioThumbnailCache } from '../../node_modules/.cache/amv-preview-tests/studioThumbnails.js';

function player() {
  return {
    src: '', dataset: {}, currentTime: 0, readyState: 0, paused: true,
    seeking: false, loads: 0, playbackRate: 1,
    load() { this.readyState = 0; this.currentTime = 0; this.loads++; },
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
    removeAttribute() { this.src = ''; },
  };
}

test('Studio keeps the prepared image at fast cuts and seeks each source independently', () => {
  const videos = [player(), player()];
  const music = { currentTime: 0, paused: true, playbackRate: 1 };
  const selected = [];
  let tick;
  const originals = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame];
  globalThis.requestAnimationFrame = (callback) => { tick = callback; return 1; };
  globalThis.cancelAnimationFrame = () => { tick = undefined; };
  try {
    const stop = startStudioPreview(music, videos, {
      fps: 30,
      cuts: [
        { source: 'a.mp4', startFrame: 0, frames: 3, sourceInUs: 300_000 },
        { source: 'b.mp4', startFrame: 3, frames: 3, sourceInUs: 4_000_000 },
        { source: 'a.mp4', startFrame: 6, frames: 3, sourceInUs: 5_000_000 },
      ],
    }, String, (index) => selected.push(index), assert.fail);
    tick();
    assert.deepEqual(videos.map((video) => video.src), ['a.mp4', 'b.mp4']);
    videos[0].readyState = 2;
    tick();
    assert.equal(videos[0].currentTime, 0.3);
    assert.equal(videos[0].dataset.visible, '');

    music.currentTime = 0.1;
    music.paused = false;
    music.playbackRate = 1.25;
    videos[1].seeking = true;
    videos[1].readyState = 2;
    tick();
    assert.equal(videos[0].dataset.visible, '', 'late decode retains the previous image');
    assert.equal(videos[1].dataset.visible, undefined);
    assert.equal(music.paused, false, 'video readiness cannot stop the song');

    videos[1].seeking = false;
    tick();
    assert.equal(videos[1].currentTime, 4);
    assert.equal(videos[1].playbackRate, 1.25);
    assert.equal(videos[1].dataset.visible, '');
    assert.equal(videos[0].dataset.visible, undefined);
    assert.equal(videos[0].currentTime, 5, 'prepares the third clip without reloading the matching source');
    assert.equal(videos[0].loads, 1);

    music.currentTime = 0.2;
    tick();
    assert.equal(videos[0].dataset.visible, '');
    assert.deepEqual(selected, [0, 1, 2]);
    music.paused = true;
    music.currentTime = 0.03;
    tick();
    videos[1].readyState = 2;
    tick();
    assert.equal(videos[1].dataset.visible, '');
    assert.ok(Math.abs(videos[1].currentTime - 0.33) < 0.00001);
    assert.equal(videos[1].paused, true);
    stop();
    assert.equal(tick, undefined);
    assert.ok(videos.every((video) => video.src === '' && video.dataset.visible === undefined));
  } finally {
    [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] = originals;
  }
});

test('Studio waits for source authorization and hides a frame while a precise seek decodes', async () => {
  const music = { currentTime: 0, paused: true, playbackRate: 1 };
  const video = player();
  let position = 0;
  Object.defineProperty(video, 'currentTime', { get: () => position, set: (time) => {
    if (time !== position) video.seeking = true;
    position = time;
  } });
  let authorize;
  const url = new Promise((resolve) => { authorize = resolve; });
  let tick;
  const originals = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame];
  globalThis.requestAnimationFrame = (callback) => { tick = callback; return 1; };
  globalThis.cancelAnimationFrame = () => { tick = undefined; };
  try {
    const stop = startStudioPreview(music, [video, player()], {
      fps: 30, cuts: [{ source: 'restored.mp4', startFrame: 0, frames: 90, sourceInUs: 0 }],
    }, () => url, () => {}, assert.fail);
    tick();
    assert.equal(video.src, '');
    authorize('asset://canonical.mp4');
    await url;
    assert.equal(video.src, 'asset://canonical.mp4');
    video.readyState = 2;
    tick();
    assert.equal(video.dataset.visible, '');
    music.currentTime = 1.5;
    tick();
    assert.equal(video.currentTime, 1.5);
    assert.equal(video.dataset.visible, undefined);
    tick();
    assert.equal(video.dataset.visible, undefined);
    video.seeking = false;
    tick();
    assert.equal(video.dataset.visible, '');
    assert.equal(video.loads, 1);
    stop();
  } finally {
    [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] = originals;
  }
});

test('Studio batches thumbnails by source, shares identical requests and isolates partial failures', async () => {
  const requests = [];
  const cache = createStudioThumbnailCache(async (source, times) => {
    requests.push([source, times]);
    return times.map((time) => time === 3 ? null : source + ':' + time);
  });
  const first = cache.get('a.mp4', 0);
  assert.equal(first, cache.get('a.mp4', 0));
  const result = await Promise.all([
    first, ...Array.from({ length: 9 }, (_, index) => cache.get('a.mp4', index + 1)), cache.get('b.mp4', 0),
  ]);
  assert.deepEqual(requests, [['a.mp4', [0, 1, 2, 3]], ['a.mp4', [4, 5, 6, 7]], ['a.mp4', [8, 9]], ['b.mp4', [0]]]);
  assert.equal(result[3], null);
  assert.equal(result[4], 'a.mp4:4');
  assert.equal(await cache.get('a.mp4', 4), 'a.mp4:4');
  assert.equal(requests.length, 4);
});

test('Studio publishes the first frame while its batch is still running', async () => {
  let release;
  const cache = createStudioThumbnailCache(async (_source, _times, onFrame) => {
    onFrame(0, 'first.bmp');
    await new Promise((resolve) => { release = resolve; });
    return ['first.bmp', 'second.bmp'];
  });
  const first = cache.get('clip.mp4', 0);
  const second = cache.get('clip.mp4', 1);
  assert.equal(await first, 'first.bmp');
  release();
  assert.equal(await second, 'second.bmp');
});

test('Studio drops obsolete queued frames and aborts a batch after its last viewer leaves', async () => {
  const active = new AbortController();
  const skipped = new AbortController();
  let start;
  const started = new Promise((resolve) => { start = resolve; });
  const cache = createStudioThumbnailCache(async (_source, times, _onFrame, signal) => {
    const aborted = new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    start({ times, aborted });
    await aborted;
    return [];
  });
  const first = cache.get('clip.mp4', 0, active.signal);
  const obsolete = cache.get('clip.mp4', 1, skipped.signal);
  skipped.abort();
  assert.equal(await obsolete, null);
  const batch = await started;
  assert.deepEqual(batch.times, [0]);
  active.abort();
  assert.equal(await first, null);
  await batch.aborted;
});

test('a thumbnail request survives when one of two viewers leaves', async () => {
  const firstView = new AbortController();
  const secondView = new AbortController();
  const cache = createStudioThumbnailCache(async (_source, times, _onFrame, signal) => {
    assert.deepEqual(times, [2]);
    assert.equal(signal.aborted, false);
    return ['still-needed.bmp'];
  });
  const first = cache.get('clip.mp4', 2, firstView.signal);
  const second = cache.get('clip.mp4', 2, secondView.signal);
  assert.equal(first, second);
  firstView.abort();
  assert.equal(await second, 'still-needed.bmp');
});

test('a late lightweight preview uses the same retimed source position and leaves the music running', () => {
  const music = { currentTime: 0.25, paused: false, playbackRate: 1 };
  const video = player();
  let tick;
  let proxy;
  const originals = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame];
  globalThis.requestAnimationFrame = (callback) => { tick = callback; return 1; };
  globalThis.cancelAnimationFrame = () => { tick = undefined; };
  try {
    const stop = startStudioPreview(music, [video, player()], {
      fps: 30, cuts: [{ source: 'original.mp4', startFrame: 0, frames: 30, sourceInUs: 1_000_000, playbackRate: 0.9 }],
    }, String, () => {}, assert.fail, () => proxy);
    tick();
    assert.equal(video.src, 'original.mp4');
    video.readyState = 2;
    tick();
    assert.equal(video.currentTime, 1.225);
    assert.equal(video.playbackRate, 0.9);
    proxy = 'proxy.mp4';
    tick();
    assert.equal(video.src, 'original.mp4', 'a proxy still being prepared does not disrupt a playing cut');
    assert.equal(music.paused, false);
    music.paused = true;
    tick();
    assert.equal(video.src, 'proxy.mp4');
    video.readyState = 2;
    tick();
    assert.equal(video.currentTime, 1.225);
    assert.equal(video.dataset.visible, '');
    stop();
  } finally {
    [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] = originals;
  }
});

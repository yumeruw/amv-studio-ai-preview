import test from 'node:test';
import assert from 'node:assert/strict';
import { timelineVideoThumbnailSamples } from '../../node_modules/.cache/amv-timeline-tests/timelineVideoThumbnails.js';

test('video thumbnail samples use the trimmed source interval and tile the clip', () => {
  const samples = timelineVideoThumbnailSamples(12.5, 4, 340);
  assert.deepEqual(samples.map((sample) => sample.timeSeconds), [13, 14, 15, 16]);
  assert.equal(samples[0].leftPercent, 0);
  assert.equal(samples.at(-1).leftPercent + samples.at(-1).widthPercent, 100);
});

test('short clips receive one representative sample and long clips stay bounded', () => {
  assert.equal(timelineVideoThumbnailSamples(0, 0.12, 24).length, 1);
  assert.equal(timelineVideoThumbnailSamples(0, 180, 100_000).length, 8);
});

test('invalid intervals and widths do not schedule thumbnail work', () => {
  assert.deepEqual(timelineVideoThumbnailSamples(0, 0, 400), []);
  assert.deepEqual(timelineVideoThumbnailSamples(-1, 2, 400), []);
  assert.deepEqual(timelineVideoThumbnailSamples(0, 2, Number.NaN), []);
});

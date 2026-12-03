import assert from 'node:assert/strict';
import test from 'node:test';
import { waveformSourceCrop } from '../../node_modules/.cache/amv-timeline-tests/timelineWaveform.js';

test('waveform source interval maps exact trim and clip duration to cached pixels', () => {
  assert.deepEqual(waveformSourceCrop(2.5, 3, 10, 1600), { sourceX: 400, sourceWidth: 480 });
});

test('waveform source crop clips a trimmed segment at the real media end', () => {
  assert.deepEqual(waveformSourceCrop(9.5, 2, 10, 1600), { sourceX: 1520, sourceWidth: 80 });
});

test('waveform source crop rejects unavailable and invalid timing instead of inventing a range', () => {
  assert.equal(waveformSourceCrop(0, 0, 10, 1600), null);
  assert.equal(waveformSourceCrop(-0.1, 1, 10, 1600), null);
  assert.equal(waveformSourceCrop(0, 1, Number.NaN, 1600), null);
  assert.equal(waveformSourceCrop(10, 1, 10, 1600), null);
});

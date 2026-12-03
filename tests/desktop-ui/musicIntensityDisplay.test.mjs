import assert from 'node:assert/strict';
import test from 'node:test';
import { musicIntensityDisplayLevel } from '../../node_modules/.cache/amv-ui-tests/musicIntensityDisplay.js';

test('normalized Librosa energy keeps its 0..1 range and absolute RMS uses a labeled dBFS display scale', () => {
  assert.equal(musicIntensityDisplayLevel(0.25, 'librosa'), 0.25);
  assert.ok(Math.abs(musicIntensityDisplayLevel(0.5, 'rust') - 0.89966) < 0.001);
  assert.ok(Math.abs(musicIntensityDisplayLevel(0.1, 'beat_this') - 2 / 3) < 0.001);
  assert.equal(musicIntensityDisplayLevel(0.0001, 'rust'), 0);
  assert.equal(musicIntensityDisplayLevel(1, 'rust'), 1);
  assert.equal(musicIntensityDisplayLevel(Number.NaN, 'rust'), 0);
});

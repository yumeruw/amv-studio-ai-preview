import test from 'node:test';
import assert from 'node:assert/strict';
import { fitPreviewFrame, samePreviewFrameSize } from '../../node_modules/.cache/amv-ui-tests/previewFrameLayout.js';

test('a monitor frame is hidden while its measured area is empty and restores after resize', () => {
  assert.equal(fitPreviewFrame(0, 0, 16 / 9), null);
  assert.deepEqual(fitPreviewFrame(640, 360, 16 / 9), { width: 640, height: 360 });
});

test('monitor frame stays within both available dimensions and rejects invalid measurements', () => {
  assert.deepEqual(fitPreviewFrame(900, 300, 16 / 9), { width: 533.3333333333333, height: 300 });
  assert.deepEqual(fitPreviewFrame(320, 600, 16 / 9), { width: 320, height: 180 });
  assert.equal(fitPreviewFrame(Number.NaN, 300, 16 / 9), null);
});

test('identical and subpixel monitor measurements do not request another style update', () => {
  const measured = fitPreviewFrame(900, 500, 16 / 9);
  assert.ok(measured);
  assert.equal(samePreviewFrameSize(measured, { ...measured }), true);
  assert.equal(samePreviewFrameSize(measured, { width: measured.width + 0.1, height: measured.height + 0.1 }), true);
  assert.equal(samePreviewFrameSize(measured, { width: measured.width + 1, height: measured.height }), false);
  assert.equal(samePreviewFrameSize(null, null), true);
  assert.equal(samePreviewFrameSize(null, measured), false);
});

test('repeated layout-mode resizes apply only actual monitor size changes', () => {
  const modeHeights = [640, 370, 170, 370, 640]; // Normal, Timeline+, Maximiser, then back.
  let applied = null;
  let writes = 0;
  for (const height of modeHeights) {
    const next = fitPreviewFrame(960, height, 16 / 9);
    if (!samePreviewFrameSize(applied, next)) {
      applied = next;
      writes += 1;
    }
    // ResizeObserver may report the same final box more than once.
    assert.equal(samePreviewFrameSize(applied, fitPreviewFrame(960, height, 16 / 9)), true);
  }
  assert.equal(writes, 5);
});

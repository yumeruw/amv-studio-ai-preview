import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import {
  calculateFrameStepTime,
  clampPreviewTime,
  formatPreviewTime,
  getFrameDuration,
  INITIAL_PREVIEW_AUDIO_STATE,
  isInteractivePreviewTarget,
  previewHoldFrameStride,
  resolvePreviewShortcut,
  shouldIgnorePreviewShortcut,
  setPreviewVolume,
  togglePreviewMute,
} from '../../node_modules/.cache/amv-preview-tests/previewCommands.js';

test('off-grid arrows step to the adjacent frame and held navigation stays bounded', () => {
  const rate = { numerator: 60, denominator: 1 };
  assert.equal(calculateFrameStepTime(0.026, 5, rate, -1), 1 / 60);
  assert.equal(calculateFrameStepTime(0.026, 5, rate, 1), 2 / 60);
  assert.equal(previewHoldFrameStride(280), 1);
  assert.equal(previewHoldFrameStride(800), 3);
  assert.equal(previewHoldFrameStride(20_000), 6);
});
import {
  clampPreviewNavigation,
  fitPreviewNavigation,
  INITIAL_PREVIEW_NAVIGATION,
  MAX_PREVIEW_ZOOM,
  panPreviewBy,
  resetPreviewNavigation,
  zoomPreviewAtPoint,
} from '../../node_modules/.cache/amv-preview-tests/previewNavigation.js';

test('frame duration uses the media exact rational frame rate', () => {
  assert.equal(getFrameDuration({ numerator: 30000, denominator: 1001 }), 1001 / 30000);
  assert.equal(getFrameDuration(undefined), null);
  assert.equal(getFrameDuration({ numerator: 0, denominator: 1 }), null);
  assert.equal(getFrameDuration({ numerator: 30, denominator: 0 }), null);
});

test('frame stepping uses the exact rational rate without accumulating offsets', () => {
  const rate = { numerator: 30000, denominator: 1001 };
  const currentTime = 100 * 1001 / 30000;
  assert.equal(calculateFrameStepTime(currentTime, null, rate, 1), 101 * 1001 / 30000);
  assert.equal(calculateFrameStepTime(currentTime, null, rate, -1), 99 * 1001 / 30000);
});

test('frame stepping clamps at the start and known end of a clip', () => {
  const rate = { numerator: 25, denominator: 1 };
  assert.equal(calculateFrameStepTime(0, 3, rate, -1), 0);
  assert.equal(calculateFrameStepTime(3, 3, rate, 1), 3);
  assert.equal(calculateFrameStepTime(3, null, rate, 1), 3 + 1 / 25);
});

test('frame stepping is unavailable when a valid media frame rate is absent', () => {
  assert.equal(calculateFrameStepTime(1, 5, undefined, 1), null);
});

test('seek targets clamp safely while preserving open-ended durations', () => {
  assert.equal(clampPreviewTime(-2, 10), 0);
  assert.equal(clampPreviewTime(12, 10), 10);
  assert.equal(clampPreviewTime(12, null), 12);
  assert.equal(clampPreviewTime(Number.NaN, 10), 0);
});

test('shortcut mapping follows the monitor commands and ignores other modifiers', () => {
  assert.equal(resolvePreviewShortcut(' '), 'toggle-playback');
  assert.equal(resolvePreviewShortcut('ArrowLeft'), 'previous-frame');
  assert.equal(resolvePreviewShortcut('ArrowRight'), 'next-frame');
  assert.equal(resolvePreviewShortcut('ArrowLeft', true), 'seek-backward-5');
  assert.equal(resolvePreviewShortcut('ArrowRight', true), 'seek-forward-5');
  assert.equal(resolvePreviewShortcut('j'), 'seek-backward-5');
  assert.equal(resolvePreviewShortcut('K'), 'toggle-playback');
  assert.equal(resolvePreviewShortcut('l'), 'seek-forward-5');
  assert.equal(resolvePreviewShortcut('s'), null);
  assert.equal(resolvePreviewShortcut('k', false, true), null);
});

test('Space toggles playback after clip, media-library, timeline and monitor selections', () => {
  for (const surface of ['image clip', 'video clip', 'audio clip', 'empty timeline', 'media library', 'monitor controls']) {
    assert.equal(shouldIgnorePreviewShortcut({
      command: 'toggle-playback',
      targetIsInteractive: true,
      targetInEditorScope: true,
    }), false, `${surface} stays in the global playback shortcut scope`);
  }
});

test('playback shortcuts ignore editing fields, modal/menu focus, handled keys and repeats', () => {
  assert.equal(shouldIgnorePreviewShortcut({ command: 'toggle-playback', targetIsEditing: true, targetInEditorScope: true }), true);
  assert.equal(shouldIgnorePreviewShortcut({ command: 'toggle-playback', activeElementIsEditing: true, activeElementInEditorScope: true }), true);
  assert.equal(shouldIgnorePreviewShortcut({ command: 'toggle-playback', defaultPrevented: true, targetInEditorScope: true }), true);
  assert.equal(shouldIgnorePreviewShortcut({ command: 'toggle-playback', repeat: true, targetInEditorScope: true }), true);
  assert.equal(shouldIgnorePreviewShortcut({ command: 'toggle-playback', timelineGestureActive: true, targetInEditorScope: true }), true);
});

test('other preview shortcuts still defer to focused controls outside the editor playback scope', () => {
  assert.equal(shouldIgnorePreviewShortcut({ command: 'next-frame', targetIsInteractive: true, targetInEditorScope: true }), true);
  assert.equal(shouldIgnorePreviewShortcut({ command: 'toggle-playback', targetIsInteractive: true }), true);
});

test('editor routes the shortcut and monitor button through the same playback action without clip interception', async () => {
  const editor = await readFile(new URL('../../src/EditorScreen.tsx', import.meta.url), 'utf8');
  const timeline = await readFile(new URL('../../src/ProjectTimeline.tsx', import.meta.url), 'utf8');
  assert.match(editor, /data-editor-playback-shortcut-scope/);
  assert.match(editor, /case 'toggle-playback':\s*toggleTransportPlayback\(\)/);
  assert.match(editor, /onClick=\{toggleTransportPlayback\}/);
  assert.match(editor, /shouldIgnorePreviewShortcut\(\{/);
  assert.match(timeline, /if \(event\.key === 'Enter'\) \{\s*event\.preventDefault\(\);\s*onSelect\(\);/);
});

test('interactive elements are excluded from global preview shortcuts', () => {
  assert.equal(isInteractivePreviewTarget(null), false);
  assert.equal(isInteractivePreviewTarget({ closest: () => ({}) }), true);
  assert.equal(isInteractivePreviewTarget({ closest: () => null }), false);
});

test('time display keeps millisecond precision and marks unavailable time', () => {
  assert.equal(formatPreviewTime(61.234), '01:01.234');
  assert.equal(formatPreviewTime(3661.234), '01:01:01.234');
  assert.equal(formatPreviewTime(null), '--:--.---');
});

test('monitor volume starts at 100 percent and clamps to the supported range', () => {
  assert.deepEqual(INITIAL_PREVIEW_AUDIO_STATE, {
    volume: 1,
    muted: false,
    previousVolume: 1,
  });
  assert.equal(setPreviewVolume(INITIAL_PREVIEW_AUDIO_STATE, 1.4).volume, 1);
  assert.equal(setPreviewVolume(INITIAL_PREVIEW_AUDIO_STATE, -0.2).volume, 0);
});

test('mute restores the volume level that was active before muting', () => {
  const atFortyPercent = setPreviewVolume(INITIAL_PREVIEW_AUDIO_STATE, 0.4);
  const muted = togglePreviewMute(atFortyPercent);
  assert.equal(muted.muted, true);
  assert.equal(muted.volume, 0.4);
  const restored = togglePreviewMute(muted);
  assert.equal(restored.muted, false);
  assert.equal(restored.volume, 0.4);
});

test('volume can be adjusted while muted and restored from zero', () => {
  const muted = togglePreviewMute(setPreviewVolume(INITIAL_PREVIEW_AUDIO_STATE, 0.65));
  const adjustedWhileMuted = setPreviewVolume(muted, 0.25);
  assert.equal(adjustedWhileMuted.muted, true);
  assert.equal(togglePreviewMute(adjustedWhileMuted).volume, 0.25);

  const atZero = setPreviewVolume(setPreviewVolume(INITIAL_PREVIEW_AUDIO_STATE, 0.7), 0);
  const restored = togglePreviewMute(atZero);
  assert.equal(restored.muted, false);
  assert.equal(restored.volume, 0.7);
});

test('zoom remains centered on the cursor position', () => {
  const viewport = { width: 800, height: 450 };
  const point = { x: 300, y: 180 };
  const zoomed = zoomPreviewAtPoint(INITIAL_PREVIEW_NAVIGATION, 2, viewport, point);
  const beforeX = (point.x - viewport.width / 2) / 1;
  const beforeY = (point.y - viewport.height / 2) / 1;
  const afterX = (point.x - viewport.width / 2 - zoomed.offsetX) / zoomed.scale;
  const afterY = (point.y - viewport.height / 2 - zoomed.offsetY) / zoomed.scale;
  assert.ok(Math.abs(beforeX - afterX) < 1e-9);
  assert.ok(Math.abs(beforeY - afterY) < 1e-9);
});

test('zoom is clamped to the fit and maximum levels', () => {
  const viewport = { width: 640, height: 360 };
  assert.deepEqual(
    zoomPreviewAtPoint(INITIAL_PREVIEW_NAVIGATION, 0.5, viewport, { x: 0, y: 0 }),
    INITIAL_PREVIEW_NAVIGATION,
  );
  assert.equal(
    zoomPreviewAtPoint(INITIAL_PREVIEW_NAVIGATION, 20, viewport, { x: 320, y: 180 }).scale,
    MAX_PREVIEW_ZOOM,
  );
});

test('panning is bounded at both horizontal and vertical edges', () => {
  const viewport = { width: 100, height: 80 };
  const zoomed = { scale: 2, offsetX: 0, offsetY: 0 };
  assert.deepEqual(panPreviewBy(zoomed, -500, 500, viewport), {
    scale: 2,
    offsetX: -50,
    offsetY: 40,
  });
  assert.deepEqual(panPreviewBy(INITIAL_PREVIEW_NAVIGATION, 20, 20, viewport), INITIAL_PREVIEW_NAVIGATION);
});

test('viewport resizing clamps the existing pan without changing zoom', () => {
  const resized = clampPreviewNavigation(
    { scale: 3, offsetX: 300, offsetY: -200 },
    { width: 100, height: 80 },
  );
  assert.deepEqual(resized, { scale: 3, offsetX: 100, offsetY: -80 });
});

test('fit and reset restore centered 100 percent framing', () => {
  assert.deepEqual(fitPreviewNavigation(), INITIAL_PREVIEW_NAVIGATION);
  assert.deepEqual(resetPreviewNavigation(), INITIAL_PREVIEW_NAVIGATION);
});

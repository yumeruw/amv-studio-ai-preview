import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { positionTimelineContextMenu, timelineContextPasteSeconds } from '../../node_modules/.cache/amv-ui-tests/timelineContextMenu.js';

const base = { menuWidth: 220, menuHeight: 240, viewportWidth: 1280, viewportHeight: 720, margin: 8 };

test('context menu keeps all corners inside the viewport and flips near lower/right edges', () => {
  const topLeft = positionTimelineContextMenu({ ...base, anchorX: 12, anchorY: 12 });
  const topRight = positionTimelineContextMenu({ ...base, anchorX: 1270, anchorY: 12 });
  const bottomLeft = positionTimelineContextMenu({ ...base, anchorX: 12, anchorY: 710 });
  const bottomRight = positionTimelineContextMenu({ ...base, anchorX: 1270, anchorY: 710 });

  assert.deepEqual(topLeft, { left: 12, top: 12, maxHeight: 704 });
  assert.equal(topRight.left, 1050);
  assert.equal(topRight.top, 12);
  assert.equal(bottomLeft.left, 12);
  assert.equal(bottomLeft.top, 470);
  assert.equal(bottomRight.left, 1050);
  assert.equal(bottomRight.top, 470);
  for (const position of [topLeft, topRight, bottomLeft, bottomRight]) {
    assert.ok(position.left >= 8 && position.left + base.menuWidth <= 1272);
    assert.ok(position.top >= 8 && position.top + base.menuHeight <= 712);
  }
});

test('menu limits its height and remains scrollable when it is taller than the viewport', () => {
  const position = positionTimelineContextMenu({ ...base, anchorX: 400, anchorY: 360, menuHeight: 900 });
  assert.equal(position.maxHeight, 704);
  assert.equal(position.top, 8);
});

test('paste-here time follows the clicked timeline coordinate through scroll and zoom, snapped to project frames', () => {
  const first = timelineContextPasteSeconds({ clientX: 1408, editAreaLeft: 200, scrollLeft: 0, startLeft: 158, pixelsPerSecond: 100, fps: 30 });
  const afterScrollAndZoom = timelineContextPasteSeconds({ clientX: 2433, editAreaLeft: 200, scrollLeft: 550, startLeft: 158, pixelsPerSecond: 250, fps: 30 });
  assert.equal(first, 10.5);
  assert.equal(afterScrollAndZoom, 10.5);
  assert.equal(timelineContextPasteSeconds({ clientX: 400, editAreaLeft: 100, scrollLeft: 0, startLeft: 158, pixelsPerSecond: 100, fps: 30 }), 1.4333333333333333);
  assert.ok(Number.isNaN(timelineContextPasteSeconds({ clientX: 0, editAreaLeft: 0, scrollLeft: 0, startLeft: 158, pixelsPerSecond: 100, fps: 0 })));
});

test('timeline context menu routes empty-row paste separately from clip and track management menus', async () => {
  const component = await readFile(new URL('../../src/ProjectTimeline.tsx', import.meta.url), 'utf8');
  assert.match(component, /target: \{ type: 'empty', trackId: track\.id, seconds \}/);
  assert.match(component, /menuTarget\.type === 'empty'/);
  assert.match(component, />\{ui\('pasteHere'\)\}<\/button>/);
  assert.match(component, />\{ui\('playheadHere'\)\}<\/button>/);
  assert.match(component, /ui\('newVideoTrack'\)/);
  assert.match(component, /ui\('newAudioTrack'\)/);
});

test('trim handles occupy separate proportional edge zones on short clips', async () => {
  const css = await readFile(new URL('../../src/ProjectTimeline.css', import.meta.url), 'utf8');
  assert.match(css, /timeline-editor-action-left-stretch,\s*\.timeline-prototype-canvas \.timeline-editor-action-right-stretch \{ width: min\(8px, 22%\);/);
  assert.match(css, /timeline-prototype-canvas \.timeline-editor-action \{ cursor: grab; \}/);
  assert.match(css, /\.timeline-clip-context-menu[\s\S]*?overflow-y: auto;/);
});
